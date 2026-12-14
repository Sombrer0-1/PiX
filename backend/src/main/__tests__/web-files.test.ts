/**
 * WebFiles 与 publish_file。临时目录，不启动模型。
 * 运行：node --import tsx --test src/main/__tests__/web-files.test.ts
 */
import assert from "node:assert/strict";
import type { Mode, OpenMode, PathLike } from "node:fs";
import * as fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, mock, test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WEB_LIMITS, type FileRef } from "../../shared/web-api.js";
import { processChatFiles } from "../chat-files.js";
import { createPublishFileTool } from "../publish-file.js";
import { WebFault, type WebFiles } from "../web-contracts.js";
import { createWebFiles } from "../web-files.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

interface Afterable {
	after(fn: () => Promise<void>): void;
}

interface OnDisk {
	metaPath: string;
	dataPath: string;
	meta: {
		v: number;
		sessionId: string;
		storedName: string;
		createdAt: string;
		file: FileRef;
	};
}

describe("WebFiles", { concurrency: 1 }, () => {
	test("中文同名保留显示名，磁盘名由服务生成，无 Content-Length 仍接收", async (t) => {
		const { root, files } = await setup(t);
		const name = "说明 文档.txt";
		const first = await files.receive("sess-a", name, streamOf(Buffer.from("甲内容")), freshSignal());
		const second = await files.receive("sess-a", name, streamOf(Buffer.from("乙内容")), freshSignal());
		assert.notEqual(first.id, second.id);
		assert.equal(first.name, name);
		assert.equal(second.name, name);
		assert.equal(first.kind, "text");
		assert.equal(first.source, "upload");

		const stored = await readMetas(root);
		assert.equal(stored.length, 2);
		for (const item of stored) {
			assert.equal(item.meta.v, 1);
			assert.equal(item.meta.sessionId, "sess-a");
			assert.equal(item.meta.storedName, "data.txt");
			assert.equal(item.meta.file.name, name);
			assert.equal(path.basename(item.dataPath), "data.txt");
			assert.equal(item.dataPath.includes("说明"), false);
			assert.match(item.meta.createdAt, /^\d{4}-\d{2}-\d{2}T/);
		}
		const byId = new Map(stored.map((item) => [item.meta.file.id, item]));
		assert.equal(await fs.promises.readFile(byId.get(first.id)!.dataPath, "utf8"), "甲内容");
		assert.equal(await fs.promises.readFile(byId.get(second.id)!.dataPath, "utf8"), "乙内容");

		const prepared = await files.prepare("sess-a", "用户原话", [second.id, first.id], freshSignal());
		assert.equal(prepared.displayText, "用户原话");
		assert.equal(prepared.displayText.includes("甲内容"), false);
		assert.equal(prepared.displayText.includes("待处理资料"), false);
		assert.ok(prepared.text.indexOf("乙内容") < prepared.text.indexOf("甲内容"));
		assert.equal(prepared.text.split("甲内容").length - 1, 1);
		assert.equal(prepared.text.split("乙内容").length - 1, 1);
		assert.equal(prepared.attachments.length, 2);
		assert.equal("content" in prepared.attachments[0]!, false);
		assert.equal("content" in prepared.attachments[1]!, false);
		assert.deepEqual(prepared.inputs.map((file) => file.id), [second.id, first.id]);
		assert.ok(prepared.text.includes(byId.get(second.id)!.dataPath));
		if (process.platform !== "win32") {
			const fileStat = await fs.promises.stat(byId.get(first.id)!.dataPath);
			const dirStat = await fs.promises.stat(path.dirname(byId.get(first.id)!.dataPath));
			assert.equal(fileStat.mode & 0o777, 0o600);
			assert.equal(dirStat.mode & 0o777, 0o700);
		}
	});

	test("零字节和声明为零的上传被拒绝", async (t) => {
		const { root, files } = await setup(t);
		await rejectsCode(() => files.receive("sess-a", "空.txt", emptyStream(), freshSignal()), "BAD_FILE");
		await rejectsCode(() => files.receive("sess-a", "空.txt", emptyStream(0), freshSignal()), "BAD_FILE");
		assert.equal((await walkNames(root)).includes("meta.json"), false);
	});

	test("声明超限不读取，少报和无长度的流中越限都会拒绝", async (t) => {
		const { root, files } = await setup(t);
		let read = false;
		const declared = new Readable({
			read() {
				read = true;
				this.push(null);
			},
		});
		Object.assign(declared, { headers: { "content-length": String(WEB_LIMITS.uploadBytes + 1) } });
		await rejectsCode(() => files.receive("sess-a", "big.bin", declared, freshSignal()), "TOO_LARGE");
		assert.equal(read, false);

		const exact = await files.receive("sess-a", "ok.txt", streamOf(Buffer.from("exact"), 5), freshSignal());
		assert.equal(exact.size, 5);
		await rejectsCode(() => files.receive("sess-a", "short.txt", streamOf(Buffer.from("abcd"), 10), freshSignal()), "BAD_FILE");
		await rejectsCode(() => files.receive("sess-a", "under.txt", streamOf(Buffer.from("0123456789"), 4), freshSignal()), "BAD_FILE");

		const counter = countingStream(1024 * 1024, 40);
		await rejectsCode(() => files.receive("sess-a", "over.bin", counter.stream, freshSignal()), "TOO_LARGE");
		assert.ok(counter.pulled() >= 17 && counter.pulled() < 24);
		const names = await walkNames(root);
		assert.equal(names.some((name) => name.endsWith(".part")), false);
		assert.equal(names.filter((name) => name === "meta.json").length, 1);
	});

	test("无效编码和空字节改为文件引用，不把内容放进提示", async (t) => {
		const { files } = await setup(t);
		const invalid = await files.receive(
			"sess-a",
			"笔记.txt",
			streamOf(Buffer.from([0xff, 0xfe, 0xfd, 0x80, 0x41])),
			freshSignal(),
		);
		const nulled = await files.receive("sess-a", "空字节.txt", streamOf(Buffer.from("hello\0world")), freshSignal());
		const prepared = await files.prepare("sess-a", "请处理", [invalid.id, nulled.id], freshSignal());
		assert.equal(prepared.displayText, "请处理");
		assert.equal(prepared.text.includes("hello"), false);
		assert.equal(prepared.text.includes("\0"), false);
		assert.equal(prepared.text.includes("\uFFFD"), false);
		assert.match(prepared.text, /无效编码或含有空字节/);
		assert.equal(prepared.images.length, 0);
		assert.equal(prepared.attachments[0]?.content, undefined);
		assert.equal(JSON.stringify(prepared.attachments).includes("hello"), false);
	});

	test("伪图片、超像素和超大图片只保留文件引用", async (t) => {
		const { files } = await setup(t);
		const fake = await files.receive("sess-a", "照片.png", streamOf(Buffer.from("NOT_A_PNG_IMAGE")), freshSignal());
		assert.equal(fake.kind, "file");
		const huge = await files.receive("sess-a", "大图.png", streamOf(hugePng()), freshSignal());
		assert.equal(huge.kind, "image");
		const tiny = await files.receive("sess-a", "小图.png", streamOf(TINY_PNG), freshSignal());
		assert.equal(tiny.kind, "image");
		const oversized = await files.receive("sess-a", "胖图.png", oversizedPng(), freshSignal());
		const prepared = await files.prepare("sess-a", "看图", [fake.id, huge.id, tiny.id, oversized.id], freshSignal());
		assert.equal(prepared.text.includes("NOT_A_PNG_IMAGE"), false);
		assert.match(prepared.text, /无法识别图片/);
		assert.equal(prepared.text.includes("IMAGE_TAIL_MARKER"), false);
		assert.match(prepared.text, /超过像素上限/);
		assert.match(prepared.text, /超过单张或合计图片大小/);
		assert.equal(prepared.displayText, "看图");
		const tinyBlock = prepared.text.split("小图.png")[1] ?? "";
		if (prepared.images.length === 1) {
			assert.equal(prepared.images[0]?.type, "image");
			assert.match(prepared.images[0]?.mimeType ?? "", /^image\//);
			assert.ok((prepared.images[0]?.data.length ?? 0) > 0);
		} else {
			assert.match(tinyBlock, /无法缩放|保留文件引用/);
		}
		assert.ok(prepared.images.length < 2);
	});

	test("Office 和 PDF 的原始字节不进提示", async (t) => {
		const { files } = await setup(t);
		const samples = [
			["发言稿.docx", "DOCX_SECRET_PAYLOAD", /Word 文档（DOCX）/],
			["幻灯.pptx", "PPTX_SECRET_PAYLOAD", /PowerPoint 文档（PPTX）/],
			["说明.pdf", "PDF_SECRET_PAYLOAD", /PDF/],
		] as const;
		const ids: string[] = [];
		for (const [name, secret] of samples) {
			const file = await files.receive("sess-a", name, streamOf(Buffer.from(secret)), freshSignal());
			ids.push(file.id);
			assert.equal(file.kind, "file");
		}
		const prepared = await files.prepare("sess-a", "请看附件", ids, freshSignal());
		const packed = JSON.stringify(prepared);
		assert.equal(prepared.displayText, "请看附件");
		assert.equal(prepared.images.length, 0);
		for (const [, secret, pattern] of samples) {
			assert.equal(packed.includes(secret), false);
			assert.match(prepared.text, pattern);
		}
		assert.match(prepared.text, /原始字节未展开/);
		assert.equal(prepared.attachments.every((item) => item.content === undefined), true);
		assert.ok(prepared.attachments[0]?.path.endsWith(`${path.sep}data.docx`));
		assert.ok(prepared.text.includes(prepared.attachments[0]!.path));
	});

	test("文本按顺序内联一次，超出预算只给名称、大小和路径", async (t) => {
		const { files } = await setup(t);
		const firstBody = textBlob("INLINE_MARKER_A", 20 * 1024);
		const csv = Buffer.from("a,b\n1,2\n");
		const thirdBody = textBlob("NOT_INLINE_MARKER_B", 20 * 1024);
		const escapedName = `报价<a>&"'>.txt`;
		const first = await files.receive("sess-a", "甲.txt", streamOf(firstBody), freshSignal());
		const table = await files.receive("sess-a", "表.csv", streamOf(csv), freshSignal());
		const third = await files.receive("sess-a", "乙.txt", streamOf(thirdBody), freshSignal());
		const escaped = await files.receive("sess-a", escapedName, streamOf(Buffer.from("hello-escape")), freshSignal());
		await rejectsCode(
			() => files.prepare("sess-a", "多了", [first.id, table.id, third.id, escaped.id, first.id], freshSignal()),
			"INVALID",
		);
		const four = await files.prepare("sess-a", "用户原话", [first.id, table.id, third.id, escaped.id], freshSignal());
		assert.equal(four.displayText, "用户原话");
		assert.equal(four.text.split("INLINE_MARKER_A").length - 1, 1);
		assert.equal(four.text.includes("NOT_INLINE_MARKER_B"), false);
		assert.match(four.text, /分段读取/);
		assert.ok(four.text.includes("a,b\n1,2\n"));
		assert.equal(four.text.split("hello-escape").length - 1, 1);
		assert.match(four.text, /name="报价&lt;a&gt;&amp;&quot;&apos;&gt;\.txt"/);
		assert.equal(four.text.includes(`name="${escapedName}"`), false);
		assert.equal(four.attachments.every((item) => !("content" in item)), true);
		assert.ok(four.text.indexOf("INLINE_MARKER_A") < four.text.indexOf("a,b"));
		const single = await files.receive(
			"sess-a",
			"太大.txt",
			streamOf(textBlob("TOO_BIG_MARKER", WEB_LIMITS.inlineTextBytes + 1)),
			freshSignal(),
		);
		const alone = await files.prepare("sess-a", "只看这个", [single.id], freshSignal());
		assert.equal(alone.text.includes("TOO_BIG_MARKER"), false);
		assert.match(alone.text, /分段读取/);
		assert.ok(alone.text.includes(String(single.size)));
		assert.ok(alone.text.includes(alone.attachments[0]!.path));
	});

	test("只接受本会话的文件，禁止重复，最多 4 个，合计 32 MiB", async (t) => {
		const { files } = await setup(t);
		const ids: string[] = [];
		for (let index = 0; index < 5; index += 1) {
			const file = await files.receive("sess-a", `n${index}.txt`, streamOf(Buffer.from(`n${index}`)), freshSignal());
			ids.push(file.id);
		}
		await rejectsCode(() => files.prepare("sess-a", "五", ids, freshSignal()), "INVALID");
		const accepted = await files.prepare("sess-a", "四", ids.slice(0, 4), freshSignal());
		assert.deepEqual(
			accepted.inputs.map((file) => file.id),
			ids.slice(0, 4),
		);
		await rejectsCode(() => files.prepare("sess-a", "重复", [ids[0]!, ids[0]!], freshSignal()), "INVALID");
		await rejectsCode(() => files.prepare("sess-b", "跨会话", [ids[0]!], freshSignal()), "NOT_FOUND");
		await rejectsCode(() => files.open("sess-b", accepted.inputs[0]!), "NOT_FOUND");
		await rejectsCode(() => files.receive("../evil", "a.txt", streamOf(Buffer.from("x")), freshSignal()), "INVALID");

		const bigIds: string[] = [];
		for (let index = 0; index < 2; index += 1) {
			const file = await files.receive("sess-a", `blob${index}.bin`, megabyteStream(16), freshSignal());
			assert.equal(file.size, WEB_LIMITS.uploadBytes);
			bigIds.push(file.id);
		}
		const extra = await files.receive("sess-a", "one.bin", streamOf(Buffer.from("z")), freshSignal());
		await rejectsCode(() => files.prepare("sess-a", "太大", [...bigIds, extra.id], freshSignal()), "TOO_LARGE");
		const capped = await files.prepare("sess-a", "刚好", bigIds, freshSignal());
		assert.equal(capped.inputs.length, 2);
		assert.equal(capped.images.length, 0);
	});

	test("路径分隔符、盘符、控制字符、保留设备名和超长名称被拒绝", async (t) => {
		const { root, files } = await setup(t);
		const rejected = ["a/b.txt", "a\\b.txt", "C:foo.txt", "D:\\foo.txt", "..\\x", "a\nb", "a\u0000b", "CON", "con.txt", "NUL.txt", "COM1.doc", "aux"];
		for (const name of rejected) {
			await rejectsCode(() => files.receive("sess-a", name, streamOf(Buffer.from("x")), freshSignal()), "INVALID");
		}
		const accepted = await files.receive("sess-a", "中".repeat(160), streamOf(Buffer.from("ok")), freshSignal());
		assert.equal(accepted.name, "中".repeat(160));
		await rejectsCode(() => files.receive("sess-a", "中".repeat(161), streamOf(Buffer.from("x")), freshSignal()), "INVALID");
		const names = await walkNames(root);
		assert.equal(names.some((name) => name.includes("b.txt") || name === "foo.txt"), false);
	});

	test("链接、管道、设备和目录不能交付", async (t) => {
		const base = await makeDir(t);
		const root = path.join(base, "files");
		const work = path.join(base, "work");
		await fs.promises.mkdir(work);
		const files = await createWebFiles(root);
		t.after(() => files.close());
		const target = path.join(work, "真实.txt");
		await fs.promises.writeFile(target, "不要复制链接目标");
		const link = path.join(work, "链接.txt");
		await fs.promises.symlink(target, link, "file");
		await withTimeout(rejectsCode(() => files.publish("sess-a", work, "链接.txt"), "BAD_FILE"));
		await withTimeout(rejectsCode(() => files.publish("sess-a", work, work), "BAD_FILE"));
		await withTimeout(rejectsCode(() => files.publish("sess-a", work, "\\\\.\\NUL"), "BAD_FILE"));

		const pipe = `\\\\.\\pipe\\pix-web-files-${Date.now()}`;
		const server = net.createServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(pipe, () => resolve());
		});
		try {
			await withTimeout(rejectsCode(() => files.publish("sess-a", work, pipe), "BAD_FILE"));
		} finally {
			server.close();
		}
		assert.equal((await walkNames(root)).includes("meta.json"), false);
		assert.equal(await fs.promises.readFile(target, "utf8"), "不要复制链接目标");
	});

	test("复制过程中源文件变化则不交付", async (t) => {
		const base = await makeDir(t);
		const root = path.join(base, "files");
		const work = path.join(base, "work");
		await fs.promises.mkdir(work);
		const source = path.join(work, "changing.txt");
		await fs.promises.writeFile(source, "version-1");
		const files = await createWebFiles(root);
		t.after(() => files.close());
		const realOpen = fs.promises.open;
		let mutated = false;
		const mocked = mock.method(fs.promises, "open", async (file: PathLike, flags?: OpenMode, mode?: Mode) => {
			const target = String(file);
			if (target.endsWith(`${path.sep}changing.txt`) && !mutated) {
				mutated = true;
				fs.writeFileSync(target, "version-1-MUTATED");
			}
			return realOpen.call(fs.promises, file, flags, mode);
		});
		try {
			await rejectsCode(() => files.publish("sess-a", work, "changing.txt"), "BAD_FILE");
			assert.equal(mutated, true);
		} finally {
			mocked.mock.restore();
		}
		assert.equal((await walkNames(root)).some((name) => name.endsWith(".part") || name === "meta.json"), false);
	});

	test("读写取消会关闭句柄并删除半成品", async (t) => {
		const { root, files } = await setup(t);
		const stopped = new AbortController();
		stopped.abort();
		await expectAbort(() => files.receive("sess-a", "停.txt", streamOf(Buffer.from("不会写入")), stopped.signal));

		const ac = new AbortController();
		let chunks = 0;
		const body = new Readable({
			read() {
				chunks += 1;
				if (chunks === 1) {
					this.push(Buffer.alloc(1024, 7));
					setImmediate(() => ac.abort());
					return;
				}
				if (ac.signal.aborted) {
					this.push(null);
					return;
				}
				this.push(Buffer.alloc(1024, 8));
			},
		});
		await expectAbort(() => files.receive("sess-a", "半.txt", body, ac.signal));
		assert.equal((await walkNames(root)).some((name) => name.endsWith(".part")), false);

		const kept = await files.receive("sess-a", "留.txt", streamOf(Buffer.from("保留")), freshSignal());
		const prepareAbort = new AbortController();
		prepareAbort.abort();
		await expectAbort(() => files.prepare("sess-a", "取消准备", [kept.id], prepareAbort.signal));
		const opened = await files.open("sess-a", kept);
		opened.body.destroy();
		await onceClose(opened.body);
		const again = await readBody((await files.open("sess-a", kept)).body);
		assert.equal(again.toString(), "保留");

		const base = path.dirname(root);
		const work = path.join(base, "work");
		await fs.promises.mkdir(work, { recursive: true });
		await fs.promises.writeFile(path.join(work, "slow.txt"), "slow");
		const publishAbort = new AbortController();
		const realOpen = fs.promises.open;
		const mocked = mock.method(fs.promises, "open", async (file: PathLike, flags?: OpenMode, mode?: Mode) => {
			const handle = await realOpen.call(fs.promises, file, flags, mode);
			if (String(file).endsWith(".part")) publishAbort.abort();
			return handle;
		});
		try {
			await expectAbort(() => files.publish("sess-a", work, "slow.txt", publishAbort.signal));
		} finally {
			mocked.mock.restore();
		}
		assert.equal((await walkNames(root)).some((name) => name.endsWith(".part")), false);
		assert.equal(await fs.promises.readFile(path.join(work, "slow.txt"), "utf8"), "slow");
	});

	test("剩余空间不足 256 MiB 时拒绝新文件和交付", async (t) => {
		const base = await makeDir(t);
		const root = path.join(base, "files");
		const work = path.join(base, "work");
		await fs.promises.mkdir(work);
		await fs.promises.writeFile(path.join(work, "a.txt"), "data");
		const files = await createWebFiles(root);
		t.after(() => files.close());
		const mocked = mock.method(fs.promises, "statfs", async () => ({
			type: 0,
			bsize: 4096,
			blocks: 1,
			bfree: 1,
			bavail: 1,
			files: 1,
			ffree: 1,
		}));
		try {
			await rejectsCode(() => files.receive("sess-a", "a.txt", streamOf(Buffer.from("x")), freshSignal()), "STORAGE");
			await rejectsCode(() => files.publish("sess-a", work, "a.txt"), "STORAGE");
		} finally {
			mocked.mock.restore();
		}
		assert.equal((await walkNames(root)).includes("meta.json"), false);
	});

	test("只清理超过 24 小时且确认未引用的文件，跳过使用中、坏记录、链接和查询失败", async (t) => {
		const base = await makeDir(t);
		const root = path.join(base, "files");
		const work = path.join(base, "work");
		await fs.promises.mkdir(work);
		const outside = path.join(work, "keep-work.txt");
		await fs.promises.writeFile(outside, "do-not-delete");
		const files = await createWebFiles(root);
		t.after(() => files.close());

		const referenced = await files.receive("sess-main", "引用.txt", streamOf(Buffer.from("ref")), freshSignal());
		const expired = await files.receive("sess-main", "过期.txt", streamOf(Buffer.from("old")), freshSignal());
		const young = await files.receive("sess-main", "新.txt", streamOf(Buffer.from("new")), freshSignal());
		const inUse = await files.receive("sess-main", "占用.txt", streamOf(Buffer.from("busy")), freshSignal());
		const bad = await files.receive("sess-bad", "坏.txt", streamOf(Buffer.from("bad")), freshSignal());
		const unknown = await files.receive("sess-null", "未知.txt", streamOf(Buffer.from("null")), freshSignal());
		for (const file of [referenced, expired, inUse, bad, unknown]) {
			await ageMeta(root, file.id, 48);
		}

		const sessionDir = path.join(root, "sess-main");
		await fs.promises.symlink(outside, path.join(sessionDir, "link-out"), "file");
		const broken = path.join(sessionDir, "brokenid");
		await fs.promises.mkdir(broken);
		await fs.promises.writeFile(path.join(broken, "meta.json"), "{");
		const oldPart = path.join(sessionDir, ".old.part");
		const newPart = path.join(sessionDir, ".new.part");
		await fs.promises.mkdir(oldPart);
		await fs.promises.mkdir(newPart);
		const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
		await fs.promises.utimes(oldPart, oldTime, oldTime);

		const opened = await files.open("sess-main", inUse);
		const refs = async (sessionId: string): Promise<ReadonlySet<string> | null> => {
			if (sessionId === "sess-bad") throw new Error("历史损坏");
			if (sessionId === "sess-null") return null;
			if (sessionId === "sess-main") return new Set([referenced.id]);
			return new Set();
		};
		await files.sweep(Date.now(), refs);
		assert.equal(await exists(metaPath(root, "sess-main", referenced.id)), true);
		assert.equal(await exists(metaPath(root, "sess-main", expired.id)), false);
		assert.equal(await exists(metaPath(root, "sess-main", young.id)), true);
		assert.equal(await exists(metaPath(root, "sess-main", inUse.id)), true);
		assert.equal(await exists(metaPath(root, "sess-bad", bad.id)), true);
		assert.equal(await exists(metaPath(root, "sess-null", unknown.id)), true);
		assert.equal(await exists(broken), true);
		assert.equal(await exists(oldPart), false);
		assert.equal(await exists(newPart), true);
		const linkStat = await fs.promises.lstat(path.join(sessionDir, "link-out"));
		assert.equal(linkStat.isSymbolicLink(), true);
		assert.equal(await fs.promises.readFile(outside, "utf8"), "do-not-delete");

		opened.body.destroy();
		await onceClose(opened.body);
		await files.sweep(Date.now(), refs);
		assert.equal(await exists(metaPath(root, "sess-main", inUse.id)), false);
		assert.equal(await exists(metaPath(root, "sess-main", referenced.id)), true);
		assert.equal(await fs.promises.readFile(outside, "utf8"), "do-not-delete");
	});

	test("publish_file 使用上下文替身，副本不随源文件变化", async (t) => {
		const base = await makeDir(t);
		const root = path.join(base, "files");
		const work = path.join(base, "work");
		await fs.promises.mkdir(work);
		const source = path.join(work, "季度 总结.txt");
		const original = Buffer.from("版本一：逐字节");
		await fs.promises.writeFile(source, original);
		const files = await createWebFiles(root);
		t.after(() => files.close());
		const tool = createPublishFileTool(files);
		assert.equal(tool.name, "publish_file");
		const schema = tool.parameters as {
			additionalProperties?: boolean;
			properties?: Record<string, unknown>;
			required?: string[];
		};
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(Object.keys(schema.properties ?? {}), ["path"]);
		assert.deepEqual(schema.required, ["path"]);

		const ctx = {
			cwd: work,
			sessionManager: { getSessionId: () => "sess-tool" },
		} as ExtensionContext;
		const result = await tool.execute("call-1", { path: "季度 总结.txt" }, undefined, undefined, ctx);
		assert.equal(result.content[0]?.type, "text");
		assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /季度 总结\.txt/);
		assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /已提供下载/);
		assert.equal(result.details.kind, "pix.web.result");
		assert.equal(result.details.version, 1);
		assert.equal(result.details.file.source, "result");
		assert.equal(result.details.file.name, "季度 总结.txt");
		const first = await readBody((await files.open("sess-tool", result.details.file)).body);
		await fs.promises.writeFile(source, "版本二：已修改");
		const second = await readBody((await files.open("sess-tool", result.details.file)).body);
		assert.deepEqual(first, original);
		assert.deepEqual(second, original);
		const absolute = await tool.execute("call-2", { path: source }, undefined, undefined, ctx);
		const third = await readBody((await files.open("sess-tool", absolute.details.file)).body);
		assert.equal(third.toString(), "版本二：已修改");
		assert.deepEqual(second, original);

		await assert.rejects(
			() => tool.execute("call-3", { path: "季度 总结.txt", extra: true } as { path: string }, undefined, undefined, ctx),
			/只接受/,
		);
		await assert.rejects(() => tool.execute("call-4", { path: "missing.txt" }, undefined, undefined, ctx), /找不到文件|不存在/);
		const ac = new AbortController();
		ac.abort();
		await expectAbort(() => tool.execute("call-5", { path: "季度 总结.txt" }, ac.signal, undefined, ctx));
		await rejectsCode(() => files.open("sess-other", result.details.file), "NOT_FOUND");
		assert.equal((await walkNames(root)).some((name) => name.endsWith(".part")), false);
	});

	test("close 可重复，之后不再接收", async (t) => {
		const { files } = await setup(t);
		await files.close();
		await files.close();
		await rejectsCode(() => files.receive("sess-a", "a.txt", streamOf(Buffer.from("x")), freshSignal()), "UNAVAILABLE");
	});

	test("processChatFiles 仍读取可信路径并把文本放进附件", async (t) => {
		const root = await makeDir(t);
		const file = path.join(root, "note.txt");
		await fs.promises.writeFile(file, "trusted");
		const processed = await processChatFiles([file], root);
		assert.match(processed.text, /trusted/);
		assert.equal(processed.attachments[0]?.content, "trusted");
	});
});

async function setup(t: Afterable): Promise<{ root: string; files: WebFiles }> {
	const root = await makeDir(t);
	const files = await createWebFiles(root);
	t.after(() => files.close());
	return { root, files };
}

async function makeDir(t: Afterable): Promise<string> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pix-web-files-"));
	t.after(async () => {
		await fs.promises.rm(dir, { recursive: true, force: true });
	});
	return dir;
}

function freshSignal(): AbortSignal {
	return new AbortController().signal;
}

function streamOf(data: Buffer, length?: number): Readable {
	const body = Readable.from([data]);
	if (length !== undefined) Object.assign(body, { headers: { "content-length": String(length) } });
	return body;
}

function emptyStream(length?: number): Readable {
	const body = new Readable({
		read() {
			this.push(null);
		},
	});
	if (length !== undefined) Object.assign(body, { headers: { "content-length": String(length) } });
	return body;
}

function countingStream(chunkSize: number, maxChunks: number): { stream: Readable; pulled: () => number } {
	let sent = 0;
	const stream = new Readable({
		read() {
			if (sent >= maxChunks) {
				this.push(null);
				return;
			}
			sent += 1;
			this.push(Buffer.alloc(chunkSize, sent & 255));
		},
	});
	return { stream, pulled: () => sent };
}

function megabyteStream(count: number): Readable {
	let sent = 0;
	return new Readable({
		read() {
			if (sent >= count) {
				this.push(null);
				return;
			}
			sent += 1;
			this.push(Buffer.alloc(1024 * 1024));
		},
	});
}

function oversizedPng(): Readable {
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(25);
	ihdr.writeUInt32BE(13, 0);
	ihdr.write("IHDR", 4, "ascii");
	ihdr.writeUInt32BE(1, 8);
	ihdr.writeUInt32BE(1, 12);
	ihdr[16] = 8;
	ihdr[17] = 2;
	const header = Buffer.concat([signature, ihdr]);
	let sent = 0;
	return new Readable({
		read() {
			if (sent === 0) {
				const first = Buffer.alloc(1024 * 1024);
				header.copy(first);
				sent += 1;
				this.push(first);
				return;
			}
			if (sent < 4) {
				sent += 1;
				this.push(Buffer.alloc(1024 * 1024));
				return;
			}
			if (sent === 4) {
				sent += 1;
				this.push(Buffer.from("IMAGE_TAIL_MARKER"));
				return;
			}
			this.push(null);
		},
	});
}

function hugePng(): Buffer {
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(25);
	ihdr.writeUInt32BE(13, 0);
	ihdr.write("IHDR", 4, "ascii");
	ihdr.writeUInt32BE(5000, 8);
	ihdr.writeUInt32BE(5000, 12);
	ihdr[16] = 8;
	ihdr[17] = 2;
	return Buffer.concat([signature, ihdr]);
}

function textBlob(marker: string, size: number): Buffer {
	const head = Buffer.from(marker);
	const buf = Buffer.alloc(size, 0x61);
	head.copy(buf);
	return buf;
}

async function readBody(body: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of body) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

async function onceClose(body: Readable): Promise<void> {
	if (body.closed) return;
	await new Promise<void>((resolve) => {
		body.once("close", () => resolve());
	});
}

async function rejectsCode(run: () => Promise<unknown>, code: string): Promise<void> {
	try {
		await run();
	} catch (error) {
		assert.ok(error instanceof WebFault, error instanceof Error ? `${error.name}: ${error.message}` : "not an error");
		assert.equal(error.code, code, error.message);
		return;
	}
	assert.fail(`expected ${code}`);
}

async function expectAbort(run: () => Promise<unknown>): Promise<void> {
	try {
		await run();
	} catch (error) {
		assert.ok(error instanceof Error, "abort should throw");
		assert.equal(error.name, "AbortError");
		return;
	}
	assert.fail("expected abort");
}

async function withTimeout(run: Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("操作超时")), 5000);
	});
	try {
		await Promise.race([run, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function walkNames(dir: string): Promise<string[]> {
	const names: string[] = [];
	async function walk(current: string): Promise<void> {
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			names.push(entry.name);
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			await walk(path.join(current, entry.name));
		}
	}
	await walk(dir);
	return names;
}

async function readMetas(root: string): Promise<OnDisk[]> {
	const found: OnDisk[] = [];
	async function walk(current: string): Promise<void> {
		const entries = await fs.promises.readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				await walk(full);
				continue;
			}
			if (entry.name !== "meta.json") continue;
			const raw = await fs.promises.readFile(full, "utf8");
			const meta = JSON.parse(raw) as OnDisk["meta"];
			found.push({ metaPath: full, dataPath: path.join(current, meta.storedName), meta });
		}
	}
	await walk(root);
	return found;
}

async function ageMeta(root: string, fileId: string, hours: number): Promise<void> {
	const metaFile = await findMeta(root, fileId);
	const meta = JSON.parse(await fs.promises.readFile(metaFile, "utf8")) as { createdAt: string };
	meta.createdAt = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
	await fs.promises.writeFile(metaFile, JSON.stringify(meta));
}

async function findMeta(root: string, fileId: string): Promise<string> {
	const metas = await readMetas(root);
	const found = metas.find((item) => item.meta.file.id === fileId);
	assert.ok(found, fileId);
	return found.metaPath;
}

function metaPath(root: string, sessionId: string, fileId: string): string {
	return path.join(root, sessionId, fileId, "meta.json");
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await fs.promises.lstat(filePath);
		return true;
	} catch {
		return false;
	}
}
