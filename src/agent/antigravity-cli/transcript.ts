import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export type StagedImage = {
	placeholder: string;
	extension: string;
	data: Buffer;
};

export type AntigravityInput = {
	systemPrompt: string;
	tools: Tool[];
	userText: string;
	stagedImages: StagedImage[];
};

type ReplayPart = string | ImageContent;

function imageExtension(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return "png";
	}
}

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block) => block.type === "image");
	return [text ? `${label}\n${text}` : label, ...images];
}

function getReplayParts(message: Message): ReplayPart[] {
	switch (message.role) {
		case "system":
			return [];
		case "user":
			return getLabelledParts("[user]", message.content);
		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function collectParts(parts: ReplayPart[], stagedImages: StagedImage[]): string {
	const out: string[] = [];
	for (const part of parts) {
		if (typeof part === "string") {
			if (part.length > 0) out.push(part);
		} else {
			const index = stagedImages.length;
			const placeholder = `__LH_STAGED_IMAGE_${index}__`;
			stagedImages.push({
				placeholder,
				extension: imageExtension(part.mimeType),
				data: Buffer.from(part.data, "base64"),
			});
			out.push(`[Attached image file: ${placeholder} — inspect it with read_file before answering]`);
		}
	}
	return out.join("\n\n");
}

function toUserParts(conversation: Message[]): ReplayPart[] {
	const [first] = conversation;
	if (conversation.length === 1 && first?.role === "user") {
		if (typeof first.content === "string") return [first.content];
		return first.content.map((block) => (block.type === "text" ? block.text : block));
	}
	return conversation.flatMap(getReplayParts);
}

export function toAntigravityInput(messages: Message[]): AntigravityInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const stagedImages: StagedImage[] = [];
	const userText = collectParts(toUserParts(conversation), stagedImages);
	return {
		systemPrompt: getCurrentSystemPrompt(messages),
		tools: getCurrentTools(messages),
		userText,
		stagedImages,
	};
}

export function materializeStagedImages(text: string, pathsByPlaceholder: ReadonlyMap<string, string>): string {
	let output = text;
	for (const [placeholder, filePath] of pathsByPlaceholder) {
		output = output.replaceAll(placeholder, filePath);
	}
	return output;
}

export function toAntigravityStreamLine(content: string): string {
	return JSON.stringify({ event: "user", message: { content } });
}
