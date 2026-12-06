/**
 * Pure, browser-safe Obsidian sync domain types, filename/folder sanitization,
 * YAML frontmatter merge, and managed-region partitioning.
 */

export const OBSIDIAN_MANAGED_START = "<!-- lh:managed:start -->";
export const OBSIDIAN_MANAGED_END = "<!-- lh:managed:end -->";
export const OBSIDIAN_UNCATEGORIZED_FOLDER = "未分类";
export const OBSIDIAN_DEFAULT_USER_NOTES = "\n## 我的笔记\n\n";

export interface ObsidianSyncItem {
	lhId: string;
	title: string;
	relativePath: string;
}

export interface ObsidianSyncConflict {
	lhId: string;
	title: string;
	relativePath: string;
	reason: string;
}

export interface ObsidianSyncReport {
	ok: true;
	targetDir: string;
	vaultName: string;
	created: ObsidianSyncItem[];
	updated: ObsidianSyncItem[];
	skipped: ObsidianSyncItem[];
	conflicts: ObsidianSyncConflict[];
	archived: ObsidianSyncItem[];
	syncedAt: string;
}

/** 清理跨平台非法文件名/目录名字符，保留中文/英文可读标题。 */
export function sanitizeObsidianSegment(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[\0-\x1f<>:"/\\|?*]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[.\s]+|[.\s]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") {
		return fallback;
	}
	return cleaned.length > 80 ? cleaned.slice(0, 80).trimEnd() : cleaned;
}

export function normalizeLineEndings(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

export interface ParsedObsidianMarkdown {
	frontmatter: Record<string, unknown>;
	beforeManaged: string;
	managedBody: string | null;
	afterManaged: string;
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		const inner = trimmed.slice(1, -1);
		if (trimmed.startsWith('"')) {
			return inner
				.replace(/\\n/g, "\n")
				.replace(/\\r/g, "\r")
				.replace(/\\"/g, '"')
				.replace(/\\\\/g, "\\");
		}
		return inner.replace(/''/g, "'");
	}
	return trimmed;
}

function parseYamlValue(raw: string): unknown {
	const trimmed = raw.trim();
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (trimmed === "null" || trimmed === "~") return null;
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		const inner = trimmed.slice(1, -1).trim();
		if (!inner) return [];
		return inner.split(",").map((item) => unquoteYamlScalar(item)).filter(Boolean);
	}
	return unquoteYamlScalar(trimmed);
}

/** 轻量 YAML Frontmatter 解析器：支持标量与常见列表（inline `[a, b]` 与 `- item`），保留未知键。 */
export function parseObsidianMarkdown(rawContent: string): ParsedObsidianMarkdown {
	const content = normalizeLineEndings(rawContent);
	const frontmatter: Record<string, unknown> = {};
	let body = content;

	if (content.startsWith("---\n")) {
		const endIdx = content.indexOf("\n---\n", 4);
		if (endIdx !== -1) {
			const yamlBlock = content.slice(4, endIdx);
			body = content.slice(endIdx + 5);
			const lines = yamlBlock.split("\n");
			let currentListKey: string | null = null;
			for (const line of lines) {
				const listItemMatch = /^\s*-\s+(.+)$/.exec(line);
				if (listItemMatch && currentListKey) {
					const existing = Array.isArray(frontmatter[currentListKey]) ? (frontmatter[currentListKey] as unknown[]) : [];
					existing.push(unquoteYamlScalar(listItemMatch[1]!));
					frontmatter[currentListKey] = existing;
					continue;
				}
				const kvMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
				if (kvMatch) {
					const key = kvMatch[1]!;
					const rest = kvMatch[2]!.trim();
					if (rest === "") {
						if (!Array.isArray(frontmatter[key])) {
							frontmatter[key] = [];
						}
						currentListKey = key;
					} else {
						const parsedVal = parseYamlValue(rest);
						if ((key === "tags" || key === "aliases") && Array.isArray(frontmatter[key]) && Array.isArray(parsedVal)) {
							frontmatter[key] = [...(frontmatter[key] as unknown[]), ...parsedVal];
						} else {
							frontmatter[key] = parsedVal;
						}
						currentListKey = null;
					}
				} else {
					currentListKey = null;
				}
			}
		}
	}

	const startIdx = body.indexOf(OBSIDIAN_MANAGED_START);
	const endIdx = body.indexOf(OBSIDIAN_MANAGED_END);
	if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
		const beforeManaged = body.slice(0, startIdx);
		const rawManaged = body.slice(startIdx + OBSIDIAN_MANAGED_START.length, endIdx);
		const managedBody = rawManaged.replace(/^\n+|\n+$/g, "");
		const afterManaged = body.slice(endIdx + OBSIDIAN_MANAGED_END.length);
		return { frontmatter, beforeManaged, managedBody, afterManaged };
	}

	return {
		frontmatter,
		beforeManaged: "",
		managedBody: null,
		afterManaged: body,
	};
}

function formatYamlScalar(value: unknown): string {
	if (typeof value === "boolean" || typeof value === "number") return String(value);
	if (value === null || value === undefined) return "null";
	const str = String(value);
	if (/[:#\[\]{}&*!|>'"%@`\n\r]/.test(str) || str.trim() !== str || str === "") {
		return `"${str
			.replace(/\\/g, "\\\\")
			.replace(/"/g, '\\"')
			.replace(/\r/g, "\\r")
			.replace(/\n/g, "\\n")}"`;
	}
	return str;
}

function toStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map((v) => String(v).trim()).filter(Boolean);
	}
	if (typeof value === "string" && value.trim()) {
		return [value.trim()];
	}
	return [];
}

function formatYamlEntries(entries: Record<string, unknown>): string[] {
	const yamlLines: string[] = ["---"];
	for (const [key, value] of Object.entries(entries)) {
		if (Array.isArray(value)) {
			if (value.length === 0) {
				yamlLines.push(`${key}: []`);
			} else {
				yamlLines.push(`${key}:`);
				for (const item of value) {
					yamlLines.push(`  - ${formatYamlScalar(item)}`);
				}
			}
		} else {
			yamlLines.push(`${key}: ${formatYamlScalar(value)}`);
		}
	}
	yamlLines.push("---");
	return yamlLines;
}

export type ObsidianNoteType = "teach" | "practice" | "paper" | "atomic" | "index";

export interface ComposeObsidianNoteInput {
	controlledFrontmatter: {
		lh_id: string;
		lh_type: ObsidianNoteType;
		lh_source?: string;
		lh_title: string;
		lh_folder: string;
		lh_updated_at: string;
		lh_managed_hash: string;
		tags: string[];
		aliases?: string[];
		folders?: string[];
		sources?: string[];
		deepen_status?: "basic" | "deepened";
	};
	managedBody: string;
	existing?: ParsedObsidianMarkdown | null;
}

/** 合并用户自定义 YAML 属性与额外 tags/aliases，并组装受控托管区 + 保留个人批注区。 */
export function composeObsidianNote(input: ComposeObsidianNoteInput): string {
	const { controlledFrontmatter, managedBody, existing } = input;
	const merged: Record<string, unknown> = existing ? { ...existing.frontmatter } : {};

	delete merged.lh_archived;
	delete merged.lh_archived_at;

	merged.lh_id = controlledFrontmatter.lh_id;
	merged.lh_type = controlledFrontmatter.lh_type;
	merged.lh_source = controlledFrontmatter.lh_source ?? "LearnHarness";
	merged.lh_title = controlledFrontmatter.lh_title;
	merged.lh_folder = controlledFrontmatter.lh_folder;
	merged.lh_updated_at = controlledFrontmatter.lh_updated_at;
	merged.lh_managed_hash = controlledFrontmatter.lh_managed_hash;

	if (controlledFrontmatter.folders !== undefined) {
		merged.folders = [...controlledFrontmatter.folders];
	}
	if (controlledFrontmatter.sources !== undefined) {
		merged.sources = [...controlledFrontmatter.sources];
	}
	if (controlledFrontmatter.deepen_status !== undefined) {
		merged.deepen_status = controlledFrontmatter.deepen_status;
	}

	const userCustomTags = toStringArray(merged.tags).filter((tag) => !tag.startsWith("lh/"));
	const mergedTags = Array.from(new Set([...controlledFrontmatter.tags, ...userCustomTags]));
	if (mergedTags.length > 0) {
		merged.tags = mergedTags;
	} else {
		delete merged.tags;
	}

	const mergedAliases = Array.from(
		new Set([...(controlledFrontmatter.aliases ?? []), ...toStringArray(merged.aliases)]),
	);
	if (controlledFrontmatter.aliases !== undefined || mergedAliases.length > 0) {
		merged.aliases = mergedAliases;
	}

	const yamlLines = formatYamlEntries(merged);

	const beforeManaged = existing?.beforeManaged ?? "";
	const afterManaged = existing
		? existing.managedBody !== null
			? existing.afterManaged
			: existing.afterManaged.trim()
				? `\n\n${existing.afterManaged.replace(/^\n+/, "")}`
				: OBSIDIAN_DEFAULT_USER_NOTES
		: OBSIDIAN_DEFAULT_USER_NOTES;

	const normalizedManaged = normalizeLineEndings(managedBody).replace(/^\n+|\n+$/g, "");
	return (
		`${yamlLines.join("\n")}\n` +
		`${beforeManaged}` +
		`${OBSIDIAN_MANAGED_START}\n` +
		`${normalizedManaged}\n` +
		`${OBSIDIAN_MANAGED_END}` +
		`${afterManaged}`
	);
}

/** 非破坏性归档标记：仅更新 YAML Frontmatter 归档字段与标签，完整保留托管区与个人批注区。 */
export function markObsidianNoteArchived(rawContent: string, archivedAt: string): string {
	const parsed = parseObsidianMarkdown(rawContent);
	const merged: Record<string, unknown> = { ...parsed.frontmatter };
	merged.lh_archived = true;
	merged.lh_archived_at = archivedAt;
	const mergedTags = Array.from(new Set([...toStringArray(merged.tags), "lh/已归档"]));
	merged.tags = mergedTags;

	const yamlLines = formatYamlEntries(merged);

	if (parsed.managedBody !== null) {
		return (
			`${yamlLines.join("\n")}\n` +
			`${parsed.beforeManaged}` +
			`${OBSIDIAN_MANAGED_START}\n` +
			`${parsed.managedBody}\n` +
			`${OBSIDIAN_MANAGED_END}` +
			`${parsed.afterManaged}`
		);
	}
	return `${yamlLines.join("\n")}\n${parsed.afterManaged}`;
}
