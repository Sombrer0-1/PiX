/**
 * 把已完成的普通文件复制进当前会话，供用户下载。
 */
import { Type } from "@earendil-works/pi-ai";
import {
	type AgentToolResult,
	defineTool,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { FileRef } from "../shared/web-api.js";
import type { WebFiles } from "./web-contracts.js";

interface PublishDetails {
	kind: "pix.web.result";
	version: 1;
	file: FileRef;
}

const parameters = Type.Object(
	{
		path: Type.String({
			description: "要交付的文件。可以是相对当前工作目录的路径，或账户有权读取的绝对路径。",
		}),
	},
	{ additionalProperties: false },
);

export function createPublishFileTool(files: Pick<WebFiles, "publish">): ToolDefinition {
	return defineTool({
		name: "publish_file",
		label: "提供下载",
		description:
			"把已完成的普通文件复制为独立副本并提供下载。参数只有 path，不能附加其他字段。目录、管道、设备、链接和复制过程中发生变化的文件不会交付。",
		promptSnippet: "复制一个已完成的文件并提供下载",
		parameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext): Promise<AgentToolResult<PublishDetails>> {
			const keys = Object.keys(params);
			if (keys.length !== 1 || keys[0] !== "path" || typeof params.path !== "string" || params.path.length === 0) {
				throw new Error("publish_file 只接受非空的 path 参数");
			}
			const file = await files.publish(ctx.sessionManager.getSessionId(), ctx.cwd, params.path, signal);
			return {
				content: [{ type: "text", text: `${file.name} 已提供下载` }],
				details: { kind: "pix.web.result", version: 1, file },
			};
		},
	});
}
