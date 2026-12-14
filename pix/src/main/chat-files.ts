import { existsSync } from "node:fs";
import { access, open, readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import type { ImageContent } from "@earendil-works/pi-ai";
import { formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";
import type { ChatMessageAttachment } from "../shared/types.js";

export const IMAGE_TYPE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export interface ProcessedChatFiles {
	text: string;
	images: ImageContent[];
	attachments: ChatMessageAttachment[];
}

export interface ProcessChatFileOptions {
	autoResizeImages?: boolean;
	/**
	 * Translate a physical (host) absolute path into the model-visible runtime
	 * path. When omitted, paths are used verbatim. Its presence also skips the
	 * macOS-only NFC/NFD/NFKC/NFKD + curly-quote existsSync probing.
	 */
	displayPath?: (physical: string) => string;
}

/** 只处理调用方已经信任的内部路径。网页上传走 splitWebMaterial。 */
export async function processChatFiles(
	filePaths: readonly string[],
	cwd: string,
	options?: ProcessChatFileOptions,
): Promise<ProcessedChatFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const toDisplay = options?.displayPath ?? ((path: string) => path);
	// When displayPath is supplied, skip the macOS-only normalization probing.
	// IO still uses the physical `cwd` and physical absolute paths.
	const skipProbe = Boolean(options?.displayPath);
	let text = "";
	const images: ImageContent[] = [];
	const attachments: ChatMessageAttachment[] = [];

	for (const filePath of filePaths) {
		const absolutePath = resolveReadPath(filePath, cwd, skipProbe);
		const visiblePath = toDisplay(absolutePath);

		try {
			await access(absolutePath);
		} catch {
			throw new Error(`File not found: ${visiblePath}`);
		}

		const fileStats = await stat(absolutePath);
		if (fileStats.size === 0) {
			attachments.push({
				path: visiblePath,
				name: basenameFromPath(absolutePath),
				kind: "file",
				size: fileStats.size,
			});
			continue;
		}

		const mimeType = await detectSupportedImageMimeTypeFromFile(absolutePath);
		if (mimeType) {
			const content = await readFile(absolutePath);
			attachments.push({
				path: visiblePath,
				name: basenameFromPath(absolutePath),
				kind: "image",
				size: fileStats.size,
			});
			let attachment: ImageContent;
			let dimensionNote: string | undefined;

			if (autoResizeImages) {
				const resized = await resizeImage(content, mimeType);
				if (!resized) {
					text += `<file name="${visiblePath}">[Image omitted: could not be resized below the inline image size limit.]</file>\n`;
					continue;
				}
				dimensionNote = formatDimensionNote(resized);
				attachment = {
					type: "image",
					mimeType: resized.mimeType,
					data: resized.data,
				};
			} else {
				attachment = {
					type: "image",
					mimeType,
					data: content.toString("base64"),
				};
			}

			images.push(attachment);
			text += dimensionNote
				? `<file name="${visiblePath}">${dimensionNote}</file>\n`
				: `<file name="${visiblePath}"></file>\n`;
		} else {
			try {
				const content = await readFile(absolutePath, "utf-8");
				attachments.push({
					path: visiblePath,
					name: basenameFromPath(absolutePath),
					kind: "text",
					size: fileStats.size,
					content,
				});
				text += `<file name="${visiblePath}">\n${content}\n</file>\n`;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Could not read file ${visiblePath}: ${message}`);
			}
		}
	}

	return { text, images, attachments };
}

function basenameFromPath(filePath: string): string {
	return filePath.split(/[/\\]/).pop() || filePath;
}

function resolveReadPath(filePath: string, cwd: string, skipProbe = false): string {
	const resolved = resolveToCwd(filePath, cwd);
	if (skipProbe) {
		return resolved;
	}
	const candidates = buildPathCandidates(resolved);

	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}

	return resolved;
}

function buildPathCandidates(filePath: string): string[] {
	const candidates = new Set<string>();
	const addCandidate = (candidate: string): void => {
		candidates.add(candidate);
		candidates.add(candidate.normalize("NFC"));
		candidates.add(candidate.normalize("NFD"));
		candidates.add(candidate.normalize("NFKC"));
		candidates.add(candidate.normalize("NFKD"));
		candidates.add(candidate.replace(/'/g, "\u2019"));
		candidates.add(candidate.replace(/\u2019/g, "'"));
		candidates.add(candidate.normalize("NFD").replace(/'/g, "\u2019"));
		candidates.add(candidate.normalize("NFD").replace(/\u2019/g, "'"));
		candidates.add(candidate.normalize("NFKC").replace(/'/g, "\u2019"));
		candidates.add(candidate.normalize("NFKC").replace(/\u2019/g, "'"));
	};

	addCandidate(filePath);
	addCandidate(tryMacOSScreenshotPath(filePath));
	return Array.from(candidates);
}

function resolveToCwd(filePath: string, cwd: string): string {
	const expanded = expandPath(filePath);
	return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function expandPath(filePath: string): string {
	let value = filePath.trim();
	if (value.startsWith("@")) value = value.slice(1);
	value = value.replace(/\u00a0/g, " ").replace(/\u202f/g, " ");
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return resolve(homedir(), value.slice(2));
	}
	return value;
}

async function detectSupportedImageMimeTypeFromFile(filePath: string): Promise<string | null> {
	const fileHandle = await open(filePath, "r");
	try {
		const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
		const { bytesRead } = await fileHandle.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);
		return detectSupportedImageMimeType(buffer.subarray(0, bytesRead));
	} finally {
		await fileHandle.close();
	}
}

export function detectSupportedImageMimeType(buffer: Uint8Array): string | null {
	if (startsWith(buffer, [0xff, 0xd8, 0xff])) {
		return buffer[3] === 0xf7 ? null : "image/jpeg";
	}
	if (startsWith(buffer, PNG_SIGNATURE)) {
		return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : null;
	}
	if (startsWithAscii(buffer, 0, "GIF")) {
		return "image/gif";
	}
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) {
		return "image/webp";
	}
	return null;
}

function tryMacOSScreenshotPath(filePath: string): string {
	return filePath.replace(/ (AM|PM)\./gi, "\u202f$1.");
}

function isPng(buffer: Uint8Array): boolean {
	return (
		buffer.length >= 16 &&
		readUint32BE(buffer, PNG_SIGNATURE.length) === 13 &&
		startsWithAscii(buffer, 12, "IHDR")
	);
}

function isAnimatedPng(buffer: Uint8Array): boolean {
	let offset = PNG_SIGNATURE.length;
	while (offset + 8 <= buffer.length) {
		const chunkLength = readUint32BE(buffer, offset);
		const chunkTypeOffset = offset + 4;
		if (startsWithAscii(buffer, chunkTypeOffset, "acTL")) return true;
		if (startsWithAscii(buffer, chunkTypeOffset, "IDAT")) return false;

		const nextOffset = offset + 8 + chunkLength + 4;
		if (nextOffset <= offset || nextOffset > buffer.length) return false;
		offset = nextOffset;
	}
	return false;
}

function readUint32BE(buffer: Uint8Array, offset: number): number {
	return (
		(buffer[offset] ?? 0) * 0x1000000 +
		((buffer[offset + 1] ?? 0) << 16) +
		((buffer[offset + 2] ?? 0) << 8) +
		(buffer[offset + 3] ?? 0)
	);
}

function startsWith(buffer: Uint8Array, bytes: number[]): boolean {
	if (buffer.length < bytes.length) return false;
	return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Uint8Array, offset: number, text: string): boolean {
	if (buffer.length < offset + text.length) return false;
	for (let index = 0; index < text.length; index++) {
		if (buffer[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

const TEXT_EXTENSIONS = new Set([
	"txt",
	"text",
	"md",
	"markdown",
	"csv",
	"tsv",
	"json",
	"jsonl",
	"log",
	"xml",
	"yaml",
	"yml",
	"html",
	"htm",
	"css",
]);

const JPEG_SCAN_BYTES = 256 * 1024;

export interface WebSplitBudget {
	textBytes: number;
	imageBytes: number;
}

export interface WebSplitLimits {
	inlineTextBytes: number;
	imageBytes: number;
	imagePixels: number;
}

export type WebMaterialSplit =
	| { disposition: "inline-text"; text: string }
	| { disposition: "inline-image"; image: ImageContent; note: string }
	| { disposition: "reference"; note: string };

export function fileExtension(name: string): string {
	const trimmed = name.replace(/[. ]+$/g, "");
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot === base.length - 1) return "";
	return base.slice(dot + 1).toLowerCase();
}

export function safeStoredExtension(name: string): string | null {
	const ext = fileExtension(name);
	if (!/^[a-z0-9]{1,8}$/.test(ext)) return null;
	return ext;
}

export function classifyStoredKind(name: string, header: Uint8Array): "text" | "image" | "file" {
	if (detectSupportedImageMimeType(header)) return "image";
	if (TEXT_EXTENSIONS.has(fileExtension(name))) return "text";
	return "file";
}

export async function splitWebMaterial(
	filePath: string,
	displayName: string,
	size: number,
	remaining: WebSplitBudget,
	limits: WebSplitLimits,
	signal?: AbortSignal,
): Promise<WebMaterialSplit> {
	if (signal?.aborted) throw abortFrom(signal);
	if (!Number.isInteger(size) || size < 0) throw new Error("文件大小无效");
	if (size === 0) return { disposition: "reference", note: "空文件，未内联。" };

	const header = await readFilePrefix(filePath, Math.min(size, IMAGE_TYPE_SNIFF_BYTES), signal);
	const mimeType = detectSupportedImageMimeType(header);
	const extension = fileExtension(displayName);
	if (mimeType) return splitImage(filePath, size, mimeType, header, remaining, limits, signal);
	if (TEXT_EXTENSIONS.has(extension)) return splitText(filePath, size, remaining, limits, signal);
	if (IMAGE_EXTENSIONS.has(extension)) return { disposition: "reference", note: "无法识别图片，保留文件引用。" };
	return { disposition: "reference", note: binaryNote(extension) };
}

async function splitText(
	filePath: string,
	size: number,
	remaining: WebSplitBudget,
	limits: WebSplitLimits,
	signal?: AbortSignal,
): Promise<WebMaterialSplit> {
	if (size > remaining.textBytes || size > limits.inlineTextBytes) {
		return { disposition: "reference", note: "文件较大，未内联。请按服务器路径分段读取。" };
	}
	const bytes = await readFilePrefix(filePath, size, signal);
	if (bytes.length !== size) throw new Error("文件在读取过程中变短");
	if (bytes.includes(0)) {
		return { disposition: "reference", note: "无效编码或含有空字节，已改为文件引用。" };
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch (error) {
		if (isAbortError(error)) throw error;
		return { disposition: "reference", note: "无效编码或含有空字节，已改为文件引用。" };
	}
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	return { disposition: "inline-text", text };
}

async function splitImage(
	filePath: string,
	size: number,
	mimeType: string,
	header: Buffer,
	remaining: WebSplitBudget,
	limits: WebSplitLimits,
	signal?: AbortSignal,
): Promise<WebMaterialSplit> {
	if (size > limits.imageBytes || size > remaining.imageBytes) {
		return { disposition: "reference", note: "超过单张或合计图片大小，保留文件引用。" };
	}
	const geometry = await imageGeometry(filePath, mimeType, header, size, signal);
	if (!geometry) return { disposition: "reference", note: "无法识别图片尺寸，保留文件引用。" };
	if (overPixels(geometry.width, geometry.height, limits.imagePixels)) {
		return { disposition: "reference", note: "超过像素上限，保留文件引用。" };
	}
	const bytes = await readFilePrefix(filePath, size, signal);
	if (bytes.length !== size) throw new Error("文件在读取过程中变短");
	if (signal?.aborted) throw abortFrom(signal);
	let resized: Awaited<ReturnType<typeof resizeImage>>;
	try {
		resized = await resizeImage(bytes, mimeType);
		if (signal?.aborted) throw abortFrom(signal);
	} catch (error) {
		if (isAbortError(error)) throw error;
		return { disposition: "reference", note: "无法缩放，保留文件引用。" };
	}
	if (!resized) return { disposition: "reference", note: "无法缩放，保留文件引用。" };
	return {
		disposition: "inline-image",
		image: { type: "image", mimeType: resized.mimeType, data: resized.data },
		note: formatDimensionNote(resized) ?? "已提供图片。",
	};
}

async function imageGeometry(
	filePath: string,
	mimeType: string,
	header: Buffer,
	size: number,
	signal?: AbortSignal,
): Promise<{ width: number; height: number } | null> {
	if (mimeType === "image/png") return pngSize(header);
	if (mimeType === "image/gif") return gifSize(header);
	if (mimeType === "image/webp") return webpSize(header);
	if (mimeType === "image/jpeg") {
		const found = jpegSize(header);
		if (found || header.length >= size || header.length >= JPEG_SCAN_BYTES) return found;
		const wider = await readFilePrefix(filePath, Math.min(size, JPEG_SCAN_BYTES), signal);
		return jpegSize(wider);
	}
	return null;
}

function binaryNote(ext: string): string {
	if (ext === "docx") return "Word 文档（DOCX）。请按路径使用本机工具读取，原始字节未展开。";
	if (ext === "doc") return "旧版 Word 文档（DOC）。请按路径使用本机工具读取，原始字节未展开。";
	if (ext === "pptx") return "PowerPoint 文档（PPTX）。请按路径使用本机工具读取，原始字节未展开。";
	if (ext === "ppt") return "旧版 PowerPoint（PPT）。请按路径使用本机工具读取，原始字节未展开。";
	if (ext === "pdf") return "PDF。请按路径使用本机工具读取，原始字节未展开。";
	if (ext === "xlsx" || ext === "xls") return "电子表格。请按路径使用本机工具读取，原始字节未展开。";
	return "二进制文件。请按路径使用本机工具读取，原始字节未展开。";
}

function overPixels(width: number, height: number, limit: number): boolean {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true;
	if (width > limit || height > limit) return true;
	return width > Math.floor(limit / height);
}

function pngSize(buffer: Uint8Array): { width: number; height: number } | null {
	if (!isPng(buffer) || buffer.length < 24) return null;
	const width = readUint32BE(buffer, 16);
	const height = readUint32BE(buffer, 20);
	if (width === 0 || height === 0) return null;
	return { width, height };
}

function gifSize(buffer: Uint8Array): { width: number; height: number } | null {
	if (buffer.length < 10 || !startsWithAscii(buffer, 0, "GIF")) return null;
	const width = buffer[6]! | (buffer[7]! << 8);
	const height = buffer[8]! | (buffer[9]! << 8);
	if (width === 0 || height === 0) return null;
	return { width, height };
}

function webpSize(buffer: Uint8Array): { width: number; height: number } | null {
	if (buffer.length < 30 || !startsWithAscii(buffer, 0, "RIFF") || !startsWithAscii(buffer, 8, "WEBP")) return null;
	const chunk = String.fromCharCode(buffer[12]!, buffer[13]!, buffer[14]!, buffer[15]!);
	if (chunk === "VP8X") {
		const width = 1 + buffer[24]! + (buffer[25]! << 8) + (buffer[26]! << 16);
		const height = 1 + buffer[27]! + (buffer[28]! << 8) + (buffer[29]! << 16);
		if (width <= 0 || height <= 0) return null;
		return { width, height };
	}
	if (chunk === "VP8 ") {
		if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
		const width = (buffer[26]! | (buffer[27]! << 8)) & 0x3fff;
		const height = (buffer[28]! | (buffer[29]! << 8)) & 0x3fff;
		if (width === 0 || height === 0) return null;
		return { width, height };
	}
	if (chunk === "VP8L") {
		if (buffer[20] !== 0x2f) return null;
		const bits = buffer[21]! | (buffer[22]! << 8) | (buffer[23]! << 16) | (buffer[24]! << 24);
		return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
	}
	return null;
}

function jpegSize(buffer: Uint8Array): { width: number; height: number } | null {
	if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 1 < buffer.length) {
		if (buffer[offset] !== 0xff) return null;
		while (offset < buffer.length && buffer[offset] === 0xff) offset++;
		if (offset >= buffer.length) return null;
		const marker = buffer[offset]!;
		offset++;
		if (marker === 0xd8) continue;
		if (marker === 0xd9 || marker === 0xda) return null;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 1 >= buffer.length) return null;
		const segmentLength = (buffer[offset]! << 8) | buffer[offset + 1]!;
		if (segmentLength < 2) return null;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof) {
			if (offset + 6 >= buffer.length) return null;
			const height = (buffer[offset + 3]! << 8) | buffer[offset + 4]!;
			const width = (buffer[offset + 5]! << 8) | buffer[offset + 6]!;
			if (width === 0 || height === 0) return null;
			return { width, height };
		}
		const next = offset + segmentLength;
		if (next <= offset || next > buffer.length) return null;
		offset = next;
	}
	return null;
}

async function readFilePrefix(filePath: string, byteCount: number, signal?: AbortSignal): Promise<Buffer> {
	if (signal?.aborted) throw abortFrom(signal);
	if (byteCount === 0) return Buffer.alloc(0);
	const handle = await open(filePath, "r");
	try {
		const buf = Buffer.alloc(byteCount);
		let offset = 0;
		while (offset < byteCount) {
			if (signal?.aborted) throw abortFrom(signal);
			const { bytesRead } = await handle.read(buf, offset, byteCount - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return buf.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

function abortFrom(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const error = new Error("操作已取消");
	error.name = "AbortError";
	return error;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}
