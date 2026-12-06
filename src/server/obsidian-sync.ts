import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import zlib from "node:zlib";
import { resolveMineruArchiveArtifacts } from "../agent/subagents/mineru.ts";
import { readPaperFigureIndex } from "../agent/subagents/paper-figures.ts";
import { comparisonPath, isWithin, realSourcePath } from "../agent/tools/file-access.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { loadPaperDocument, relocatePaperArtifactsIfStale, type PaperDocumentIndex } from "../agent/tools/paper-document.ts";
import type { ChatKind, ChatRecord, ChatSummary, PaperArtifacts } from "../core/contracts/chat.ts";
import type { GraphNode, NotesSource, Position } from "../core/contracts/graph.ts";
import { derivePlanStatusesLh } from "../core/contracts/plan.ts";
import { getGraph } from "../core/graph.ts";
import { isMineruPdfPath, isValidMineruCacheKey } from "../core/mineru.ts";
import { userFacingTextOf } from "../core/native-messages.ts";
import {
	extractPracticeInsights,
	matchPracticeProblemToNode,
	renderObsidianAtomicNote,
	type AtomicNotePracticeExample,
	type AtomicNoteProvenanceSource,
	type AtomicNoteWeakPoint,
	type ObsidianAssociatedAtomicNote,
} from "../core/obsidian-atomic.ts";
import {
	renderObsidianPaperCanvas,
	renderObsidianTeachCanvas,
	renderObsidianTopicGraphCanvas,
	type CanvasPaperSectionStage,
	type CanvasPropositionInput,
	type JsonCanvasDocument,
} from "../core/obsidian-canvas.ts";
import {
	renderObsidianFolderIndex,
	renderObsidianRootIndex,
	type FolderIndexAtomicEntry,
	type FolderIndexSessionEntry,
	type FolderIndexSubfolderEntry,
	type FolderIndexWeakPointEntry,
	type RootIndexAtomicEntry,
	type RootIndexFolderEntry,
	type RootIndexSessionEntry,
	type RootIndexWeakPointEntry,
} from "../core/obsidian-index.ts";
import {
	planSectionedPaperExport,
	renderSectionedPaperBundle,
	type PaperFigureAssetTarget,
	type PaperParagraphInput,
} from "../core/obsidian-paper.ts";
import {
	renderObsidianLearningRecord,
	sanitizeObsidianBlockId,
	type LegacyPaperContext,
	type ObsidianAssetFile,
	type ObsidianWeakPoint,
} from "../core/obsidian-record.ts";
import {
	composeObsidianNote,
	markObsidianNoteArchived,
	normalizeLineEndings,
	OBSIDIAN_UNCATEGORIZED_FOLDER,
	parseObsidianMarkdown,
	sanitizeObsidianSegment,
	type ObsidianNoteType,
	type ObsidianSyncConflict,
	type ObsidianSyncItem,
	type ObsidianSyncReport,
} from "../core/obsidian-sync.ts";
import { inferPaperBilingual } from "../core/paper-excerpt.ts";
import {
	extractFigureReferences,
	fusePaperFiguresWithIndex,
	normalizeFigureRelativePath,
	type PaperFigureIndex,
} from "../core/paper-figures.ts";
import {
	isPaperSectionThreadsEnabled,
} from "../core/paper-outline.ts";
import { readPluginQuestionMessageAnnotation } from "../core/plugin-questions.ts";
import { birthSessionOf } from "../core/session-clusters.ts";
import { buildZipArchive, type ZipArchiveEntry } from "../core/obsidian-zip.ts";
import { collectPaperWorkbenchArtifacts } from "../core/paper-workbench-projection.ts";
import type { SourceFolder, SourceOrganization } from "../core/source-organization.ts";
import type {
	ObsidianManifestPracticeLink,
	ObsidianManifestWeakPoint,
	ObsidianSyncManifest,
	ObsidianSyncManifestEntry,
} from "../core/ports.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { resolveOfflineKitBundles } from "../visual-engine/kits.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { validateObsidianVaultPath } from "./obsidian-vault.ts";
import { effectiveSettings, stores } from "./stores.ts";

setFileAccessPolicy(fileAccessPolicy);

const FILENAME_FIGURE_RE = /(?:^|[_/\-])(fig(?:ure)?|table|tab)[_.\-\s]*([0-9]+[a-zA-Z]?(?:[.\-][0-9a-zA-Z]+)*)/i;

function sha256(text: string): string {
	return createHash("sha256").update(normalizeLineEndings(text).trim(), "utf-8").digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function toPosixRel(targetDir: string, absPath: string): string {
	return path.relative(targetDir, absPath).split(path.sep).join("/");
}

function fromPosixRel(targetDir: string, relPath: string): string {
	return path.join(targetDir, ...relPath.split("/"));
}

interface VaultTargetFS {
	readonly isMemory: boolean;
	readonly files?: Map<string, Uint8Array>;
	exists(relPath: string): boolean;
	hasNonDirConflict(relDir: string): boolean;
	hasDir(relDir: string): boolean;
	readUtf8(relPath: string): string;
	writeUtf8(relPath: string, content: string): void;
	writeBinary(relPath: string, bytes: Uint8Array): void;
	unlink(relPath: string): void;
	cleanupEmptyDirs(relDir: string): void;
	scanMarkdownFiles(): VaultMarkdownIndex;
}

function createDiskVaultTargetFS(targetDir: string): VaultTargetFS {
	return {
		isMemory: false,
		exists(relPath) {
			return fs.existsSync(fromPosixRel(targetDir, relPath));
		},
		hasNonDirConflict(relDir) {
			try {
				return !fs.statSync(fromPosixRel(targetDir, relDir)).isDirectory();
			} catch {
				return false;
			}
		},
		hasDir(relDir) {
			try {
				return fs.statSync(fromPosixRel(targetDir, relDir)).isDirectory();
			} catch {
				return false;
			}
		},
		readUtf8(relPath) {
			return fs.readFileSync(fromPosixRel(targetDir, relPath), "utf-8");
		},
		writeUtf8(relPath, content) {
			const abs = fromPosixRel(targetDir, relPath);
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			writeFileAtomicSync(abs, content);
		},
		writeBinary(relPath, bytes) {
			const abs = fromPosixRel(targetDir, relPath);
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			const tmp = `${abs}.tmp-${randomUUID()}`;
			fs.writeFileSync(tmp, bytes);
			fs.renameSync(tmp, abs);
		},
		unlink(relPath) {
			fs.unlinkSync(fromPosixRel(targetDir, relPath));
		},
		cleanupEmptyDirs(relDir) {
			cleanupEmptyDirs(fromPosixRel(targetDir, relDir), targetDir);
		},
		scanMarkdownFiles() {
			return scanVaultMarkdownFiles(targetDir);
		},
	};
}

function createMemoryVaultTargetFS(): VaultTargetFS {
	const files = new Map<string, Uint8Array>();
	return {
		isMemory: true,
		files,
		exists(relPath) {
			return files.has(relPath);
		},
		hasNonDirConflict(relDir) {
			return files.has(relDir);
		},
		hasDir() {
			return false;
		},
		readUtf8(relPath) {
			const buf = files.get(relPath);
			return buf ? Buffer.from(buf).toString("utf-8") : "";
		},
		writeUtf8(relPath, content) {
			files.set(relPath, Buffer.from(content, "utf-8"));
		},
		writeBinary(relPath, bytes) {
			files.set(relPath, bytes);
		},
		unlink(relPath) {
			files.delete(relPath);
		},
		cleanupEmptyDirs() {
			// No-op in memory
		},
		scanMarkdownFiles() {
			return { diskByLhId: new Map(), diskLhIdByPath: new Map(), allDiskMdPaths: new Set() };
		},
	};
}

function extractChatIdFromLhId(lhId: string): string | null {
	if (!lhId.startsWith("chat:")) return null;
	const rest = lhId.slice("chat:".length);
	const colon = rest.indexOf(":");
	return colon === -1 ? rest : rest.slice(0, colon);
}

function belongsToChat(lhId: string | undefined, chatId: string): boolean {
	if (!lhId) return false;
	return extractChatIdFromLhId(lhId) === chatId;
}

interface VaultMarkdownIndex {
	diskByLhId: Map<string, string>;
	diskLhIdByPath: Map<string, string>;
	allDiskMdPaths: Set<string>;
}

/** 扫描同步根目录内所有 .md 文件，建立 lh_id <-> 相对路径 索引以识别 Obsidian 侧改名/移动与碰撞。 */
function scanVaultMarkdownFiles(targetDir: string): VaultMarkdownIndex {
	const diskByLhId = new Map<string, string>();
	const diskLhIdByPath = new Map<string, string>();
	const allDiskMdPaths = new Set<string>();

	function walk(dir: string): void {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === ".obsidian" || entry.name === ".git" || entry.name === "node_modules") {
				continue;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
				const rel = toPosixRel(targetDir, full);
				allDiskMdPaths.add(rel);
				try {
					const raw = fs.readFileSync(full, "utf-8");
					const parsed = parseObsidianMarkdown(raw);
					const lhId = typeof parsed.frontmatter.lh_id === "string" ? parsed.frontmatter.lh_id.trim() : "";
					if (lhId) {
						if (!diskByLhId.has(lhId)) {
							diskByLhId.set(lhId, rel);
						}
						diskLhIdByPath.set(rel, lhId);
					}
				} catch {
					// ignore unreadable markdown file
				}
			}
		}
	}

	walk(targetDir);
	return { diskByLhId, diskLhIdByPath, allDiskMdPaths };
}

function resolveDeterministicRelPath(
	segments: string[],
	baseName: string,
	uniqueHint: string,
	lhId: string,
	usedPaths: Set<string>,
	index: VaultMarkdownIndex,
): string {
	const isAvailable = (rel: string): boolean => {
		if (usedPaths.has(rel)) return false;
		if (!index.allDiskMdPaths.has(rel)) return true;
		return index.diskLhIdByPath.get(rel) === lhId;
	};

	const primary = [...segments, `${baseName}.md`].join("/");
	if (isAvailable(primary)) return primary;

	const shortBase = `${baseName}-${uniqueHint.slice(0, 6)}`;
	const withShortId = [...segments, `${shortBase}.md`].join("/");
	if (isAvailable(withShortId)) return withShortId;

	let counter = 2;
	while (true) {
		const candidate = [...segments, `${shortBase}-${counter}.md`].join("/");
		if (isAvailable(candidate)) return candidate;
		counter++;
	}
}

function resolveDeterministicPaperDirRel(
	segments: string[],
	baseName: string,
	chatId: string,
	usedPaperDirs: Set<string>,
	index: VaultMarkdownIndex,
	vfs: VaultTargetFS,
): string {
	const isDirAvailable = (dirRel: string): boolean => {
		if (usedPaperDirs.has(dirRel)) return false;
		if (vfs.hasNonDirConflict(dirRel)) return false;
		if (!vfs.hasDir(dirRel)) return true;
		const prefix = `${dirRel}/`;
		for (const mdRel of index.allDiskMdPaths) {
			if (!mdRel.startsWith(prefix)) continue;
			const owner = index.diskLhIdByPath.get(mdRel);
			if (!belongsToChat(owner, chatId)) return false;
		}
		return true;
	};

	const primary = [...segments, baseName].join("/");
	if (isDirAvailable(primary)) return primary;

	const shortBase = `${baseName}-${chatId.slice(0, 6)}`;
	const withShortId = [...segments, shortBase].join("/");
	if (isDirAvailable(withShortId)) return withShortId;

	let counter = 2;
	while (true) {
		const candidate = [...segments, `${shortBase}-${counter}`].join("/");
		if (isDirAvailable(candidate)) return candidate;
		counter++;
	}
}

/** 仅清理真正为空的旧目录，保留任何包含用户非托管文件的目录，且绝不删除同步根目录本身。 */
function cleanupEmptyDirs(startDir: string, stopRoot: string): void {
	const stopCmp = comparisonPath(stopRoot);
	let current = path.resolve(startDir);
	while (comparisonPath(current) !== stopCmp && isWithin(comparisonPath(current), stopCmp)) {
		try {
			const entries = fs.readdirSync(current);
			if (entries.length > 0) break;
			fs.rmdirSync(current);
			current = path.dirname(current);
		} catch {
			break;
		}
	}
}

function collectFolderSubtreeIds(org: SourceOrganization, rootFolderId: string): Set<string> | null {
	const exists = org.folders.some((f) => f.id === rootFolderId);
	if (!exists) return null;
	const ids = new Set<string>([rootFolderId]);
	let added = true;
	while (added) {
		added = false;
		for (const folder of org.folders) {
			if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
				ids.add(folder.id);
				added = true;
			}
		}
	}
	return ids;
}

function resolveFolderSegments(org: SourceOrganization, chatId: string): { folderId: string | null; segments: string[] } {
	const placement = org.placements[chatId];
	if (!placement?.folderId) {
		return { folderId: null, segments: [OBSIDIAN_UNCATEGORIZED_FOLDER] };
	}
	const byId = new Map<string, SourceFolder>(org.folders.map((f) => [f.id, f]));
	const segments: string[] = [];
	const visited = new Set<string>();
	let curId: string | null = placement.folderId;
	while (curId && !visited.has(curId)) {
		visited.add(curId);
		const folder = byId.get(curId);
		if (!folder) break;
		segments.unshift(sanitizeObsidianSegment(folder.name, folder.id));
		curId = folder.parentId;
	}
	if (segments.length === 0) {
		return { folderId: null, segments: [OBSIDIAN_UNCATEGORIZED_FOLDER] };
	}
	return { folderId: placement.folderId, segments };
}

function materializeAssets(vfs: VaultTargetFS, assets: readonly ObsidianAssetFile[]): void {
	if (assets.length === 0) return;
	for (const asset of assets) {
		const relPath = `资源/${asset.filename}`;
		if (vfs.exists(relPath)) continue;
		if (asset.encoding === "base64") {
			vfs.writeBinary(relPath, Buffer.from(asset.content, "base64"));
		} else {
			vfs.writeUtf8(relPath, asset.content);
		}
	}
}

function resolvePaperImageAbsolutePath(artifacts: PaperArtifacts, relPath: string): string {
	const cleaned = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
	const imagesDir = artifacts.imagesDir ? resolveSourcePath(artifacts.imagesDir) : undefined;
	const markdownDir = path.dirname(resolveSourcePath(artifacts.markdownPath));
	const candidate =
		imagesDir && cleaned.startsWith("images/")
			? path.join(imagesDir, cleaned.slice("images/".length))
			: path.isAbsolute(relPath)
				? relPath
				: path.resolve(markdownDir, cleaned);
	return resolveSourcePath(candidate);
}

async function resolveVerifiedPaperPdfPath(artifacts: PaperArtifacts): Promise<string | null> {
	if (artifacts.cacheKey && isValidMineruCacheKey(artifacts.cacheKey)) {
		try {
			const archive = await resolveMineruArchiveArtifacts(artifacts.cacheKey);
			if (archive?.originalPath && isMineruPdfPath(archive.originalPath)) {
				const realArchiveRoot = realSourcePath(archive.cacheDir);
				const realArchivedPdf = realSourcePath(archive.originalPath);
				if (isWithin(realArchivedPdf, realArchiveRoot, process.platform === "win32")) {
					const candidate = resolveSourcePath(realArchivedPdf);
					const stat = await fsPromises.stat(candidate);
					if (stat.isFile()) return candidate;
				}
			}
		} catch {
			// fallback below
		}
	}

	if (artifacts.pdfPath) {
		try {
			const candidate = resolveSourcePath(artifacts.pdfPath);
			if (isMineruPdfPath(candidate)) {
				const stat = await fsPromises.stat(candidate);
				if (stat.isFile()) return candidate;
			}
		} catch {
			// unavailable
		}
	}
	return null;
}

interface LoadedPaperExportData {
	paragraphs: PaperParagraphInput[];
	translations: Record<string, string>;
	bilingual: boolean;
	pageCount?: number;
	figures: PaperFigureAssetTarget[];
	figureFilenameByPath: Map<string, string>;
	decorativePaths: Set<string>;
	pdfAssetFilename: string | null;
	pdfDisplayName?: string;
	assets: ObsidianAssetFile[];
}

function extractFilenameFigureKey(relPath: string): string | null {
	const base = relPath.split(/[\\/]/).pop() ?? "";
	const stem = base.replace(/\.[^.]+$/, "");
	const match = FILENAME_FIGURE_RE.exec(stem);
	if (!match) return null;
	const prefix = match[1]!.toLowerCase();
	const id = match[2]!.toLowerCase();
	const kind = prefix.startsWith("tab") ? "table" : "fig";
	return `${kind}:${id}`;
}

async function loadServerPaperExportData(
	chat: ChatRecord,
	includePaperPdf: boolean,
): Promise<LoadedPaperExportData> {
	const paper = chat.paper!;
	const artifacts = paper.artifacts ? await relocatePaperArtifactsIfStale(paper.artifacts) : undefined;

	let doc: PaperDocumentIndex | null = null;
	if (artifacts) {
		try {
			doc = await loadPaperDocument(artifacts);
		} catch {
			doc = null;
		}
	}

	const paragraphs: PaperParagraphInput[] = doc
		? doc.paragraphs.map((p) => ({
				index: p.index,
				id: p.id,
				page: p.page,
				sectionId: p.sectionId,
				sectionTitle: p.sectionTitle,
				text: p.text,
			}))
		: (artifacts?.paragraphSnapshot ?? []).map((p, idx) => ({
				index: idx + 1,
				id: `p${idx + 1}`,
				page: p.page,
				sectionId: null,
				sectionTitle: null,
				text: p.markdown,
			}));

	const { excerptStats } = collectPaperWorkbenchArtifacts(paper, chat.messages);
	const bilingual = inferPaperBilingual({
		language: artifacts?.language,
		excerptStats,
	});
	const translations: Record<string, string> = {
		...(paper.translations ?? {}),
		...excerptStats.translations,
	};

	const assetsByFilename = new Map<string, ObsidianAssetFile>();
	const figureFilenameByPath = new Map<string, string>();
	const decorativePaths = new Set<string>();
	const figures: PaperFigureAssetTarget[] = [];

	if (doc && artifacts) {
		let persistedIndex: PaperFigureIndex | null = null;
		try {
			persistedIndex = await readPaperFigureIndex({
				chatId: chat.id,
				artifacts,
				chatSettings: chat.settings,
				chatStore: stores.chatStore,
			});
		} catch {
			persistedIndex = paper.figureIndex ?? null;
		}
		const fused = fusePaperFiguresWithIndex(doc.figures, persistedIndex, (rel) => rel);

		for (const dec of fused.ignoredFigures) {
			const norm = normalizeFigureRelativePath(dec.path);
			if (!norm) continue;
			decorativePaths.add(norm);
			if (!norm.startsWith("images/")) decorativePaths.add(`images/${norm}`);
		}

		for (const group of fused.figures) {
			for (const item of group.items) {
				const norm = normalizeFigureRelativePath(item.path);
				if (!norm) continue;
				try {
					const absPath = resolvePaperImageAbsolutePath(artifacts, norm);
					const bytes = await fsPromises.readFile(absPath);
					const hash = sha256Bytes(bytes).slice(0, 12);
					const ext = path.extname(absPath).toLowerCase() || ".png";
					const filename = `paper-fig-${hash}${ext}`;
					if (!assetsByFilename.has(filename)) {
						assetsByFilename.set(filename, {
							kind: "paper-figure",
							hash,
							filename,
							encoding: "base64",
							content: bytes.toString("base64"),
						});
					}
					figureFilenameByPath.set(norm, filename);
					if (!norm.startsWith("images/")) {
						figureFilenameByPath.set(`images/${norm}`, filename);
					} else {
						figureFilenameByPath.set(norm.slice("images/".length), filename);
					}

					const keySet = new Set<string>();
					for (const k of item.keys) keySet.add(k);
					if (item.primaryKey) keySet.add(item.primaryKey);
					for (const textSource of [item.label, item.caption]) {
						if (!textSource) continue;
						for (const ref of extractFigureReferences(textSource)) {
							for (const k of ref.keys) keySet.add(k);
						}
					}
					const fnKey = extractFilenameFigureKey(norm);
					if (fnKey) keySet.add(fnKey);

					if (keySet.size > 0) {
						figures.push({
							keys: Array.from(keySet),
							...(item.parentKey ? { parentKey: item.parentKey } : {}),
							filename,
							...(item.label ? { label: item.label } : {}),
						});
					}
				} catch {
					// Skip missing or unauthorized figure file without failing whole sync
				}
			}
		}
	}

	let pdfAssetFilename: string | null = null;
	let pdfDisplayName: string | undefined;
	if (includePaperPdf && artifacts) {
		const resolvedPdf = await resolveVerifiedPaperPdfPath(artifacts);
		if (resolvedPdf) {
			try {
				const bytes = await fsPromises.readFile(resolvedPdf);
				const hash = sha256Bytes(bytes).slice(0, 12);
				const filename = `paper-${hash}.pdf`;
				if (!assetsByFilename.has(filename)) {
					assetsByFilename.set(filename, {
						kind: "paper-pdf",
						hash,
						filename,
						encoding: "base64",
						content: bytes.toString("base64"),
					});
				}
				pdfAssetFilename = filename;
				pdfDisplayName = paper.source.label || path.basename(resolvedPdf);
			} catch {
				pdfAssetFilename = null;
			}
		}
	}

	return {
		paragraphs,
		translations,
		bilingual,
		pageCount: doc?.pageCount ?? artifacts?.pageCount,
		figures,
		figureFilenameByPath,
		decorativePaths,
		pdfAssetFilename,
		pdfDisplayName,
		assets: Array.from(assetsByFilename.values()),
	};
}

interface SyncNoteTargetResolution {
	actualRelPath: string | undefined;
	targetRelPath: string;
	desiredMirrorRelPath: string;
}

function resolveNoteTarget(params: {
	lhId: string;
	folderId: string | null;
	desiredMirrorRelPath: string;
	preferredBaseSegments: string[];
	preferredFileBase: string;
	uniqueHint: string;
	manifest: ObsidianSyncManifest;
	vaultIndex: VaultMarkdownIndex;
	usedPaths: Set<string>;
	vfs: VaultTargetFS;
}): SyncNoteTargetResolution {
	const { lhId, folderId, desiredMirrorRelPath, manifest, vaultIndex, usedPaths, vfs } = params;
	const manifestEntry = manifest.entries[lhId];
	let actualRelPath = vaultIndex.diskByLhId.get(lhId);
	if (!actualRelPath && manifestEntry) {
		if (vfs.exists(manifestEntry.relativePath)) {
			actualRelPath = manifestEntry.relativePath;
		}
	}

	const prevLhMirrorPath = manifestEntry?.lhMirrorPath ?? manifestEntry?.relativePath;
	const lhSideChanged =
		!manifestEntry ||
		manifestEntry.folderId !== folderId ||
		prevLhMirrorPath !== desiredMirrorRelPath;

	let targetRelPath: string;
	if (!lhSideChanged && actualRelPath) {
		targetRelPath = actualRelPath;
	} else if (!manifestEntry) {
		targetRelPath = resolveDeterministicRelPath(
			params.preferredBaseSegments,
			params.preferredFileBase,
			params.uniqueHint,
			lhId,
			usedPaths,
			vaultIndex,
		);
	} else {
		targetRelPath = desiredMirrorRelPath;
		if (usedPaths.has(targetRelPath) || (vaultIndex.allDiskMdPaths.has(targetRelPath) && vaultIndex.diskLhIdByPath.get(targetRelPath) !== lhId)) {
			const dirSegments = desiredMirrorRelPath.split("/").slice(0, -1);
			targetRelPath = resolveDeterministicRelPath(
				dirSegments,
				params.preferredFileBase,
				params.uniqueHint,
				lhId,
				usedPaths,
				vaultIndex,
			);
		}
	}
	usedPaths.add(targetRelPath);
	return { actualRelPath, targetRelPath, desiredMirrorRelPath };
}

function stripMdExt(relPath: string): string {
	return relPath.replace(/\.md$/i, "");
}

interface FolderMeta {
	folderId: string | null;
	folderName: string;
	folderPath: string;
	parentFolderPath: string | null;
	indexLhId: string;
}

function indexLhIdOfFolder(folderId: string | null): string {
	return folderId ? `index:folder:${folderId}` : "index:uncategorized";
}

function resolveFolderChain(org: SourceOrganization, folderId: string | null): {
	folderId: string | null;
	segments: string[];
	folderPath: string;
	chain: FolderMeta[];
} {
	if (!folderId) {
		return {
			folderId: null,
			segments: [OBSIDIAN_UNCATEGORIZED_FOLDER],
			folderPath: OBSIDIAN_UNCATEGORIZED_FOLDER,
			chain: [
				{
					folderId: null,
					folderName: OBSIDIAN_UNCATEGORIZED_FOLDER,
					folderPath: OBSIDIAN_UNCATEGORIZED_FOLDER,
					parentFolderPath: null,
					indexLhId: "index:uncategorized",
				},
			],
		};
	}

	const byId = new Map<string, SourceFolder>(org.folders.map((f) => [f.id, f]));
	const rawFolders: SourceFolder[] = [];
	const visited = new Set<string>();
	let curId: string | null = folderId;
	while (curId && !visited.has(curId)) {
		visited.add(curId);
		const folder = byId.get(curId);
		if (!folder) break;
		rawFolders.unshift(folder);
		curId = folder.parentId;
	}

	if (rawFolders.length === 0) {
		return resolveFolderChain(org, null);
	}

	const segments: string[] = [];
	const chain: FolderMeta[] = [];
	for (const f of rawFolders) {
		const seg = sanitizeObsidianSegment(f.name, f.id);
		const parentFolderPath = segments.length > 0 ? segments.join("/") : null;
		segments.push(seg);
		const folderPath = segments.join("/");
		chain.push({
			folderId: f.id,
			folderName: f.name,
			folderPath,
			parentFolderPath,
			indexLhId: indexLhIdOfFolder(f.id),
		});
	}

	return {
		folderId,
		segments,
		folderPath: segments.join("/"),
		chain,
	};
}

const CONTROLLED_YAML_KEYS = new Set([
	"lh_id",
	"lh_type",
	"lh_source",
	"lh_title",
	"lh_folder",
	"lh_updated_at",
	"lh_managed_hash",
	"tags",
	"aliases",
	"folders",
	"sources",
	"deepen_status",
	"lh_archived",
	"lh_archived_at",
]);

function isUnmodifiedGeneratedIndexFile(rawDisk: string, expectedManagedHash: string | undefined): boolean {
	if (!expectedManagedHash) return false;
	const parsed = parseObsidianMarkdown(rawDisk);
	if (parsed.managedBody === null) return false;
	if (sha256(parsed.managedBody) !== expectedManagedHash) return false;
	if (parsed.beforeManaged.trim() !== "") return false;
	const trimmedAfter = parsed.afterManaged.trim();
	if (trimmedAfter !== "" && trimmedAfter !== "## 我的笔记") return false;
	for (const [key, value] of Object.entries(parsed.frontmatter)) {
		if (!CONTROLLED_YAML_KEYS.has(key)) return false;
		if (key === "tags" && Array.isArray(value) && value.some((t) => typeof t === "string" && !t.startsWith("lh/"))) {
			return false;
		}
		if (key === "aliases" && Array.isArray(value) && value.length > 0) {
			return false;
		}
	}
	return true;
}

function sourceFolderLabel(org: SourceOrganization, sourceId: string): { folderId: string | null; folderPath: string; chain: FolderMeta[] } {
	const fid = org.placements[sourceId]?.folderId ?? null;
	const resolved = resolveFolderChain(org, fid);
	return { folderId: resolved.folderId, folderPath: resolved.folderPath, chain: resolved.chain };
}

function firstTeacherExcerpt(chat: ChatRecord, messageId: string, sectionId?: string): string | undefined {
	const pool =
		chat.kind === "paper" && chat.paper && isPaperSectionThreadsEnabled(chat.paper)
			? (sectionId ? chat.paper.sections?.[sectionId]?.messages : undefined) ??
				Object.values(chat.paper.sections ?? {}).flatMap((s) => s.messages)
			: chat.messages;
	const msg = pool.find((m) => m.id === messageId && m.role === "assistant");
	if (!msg) return undefined;
	const texts = userFacingTextOf(msg.content);
	return texts[0]?.trim() || undefined;
}

function sectionTitleOfPaper(chat: ChatRecord, sectionId: string): string {
	if (sectionId === "overview") return "全篇鸟瞰";
	if (sectionId === "synthesis") return "收尾复盘";
	const fromOutline = chat.paper?.outline?.sections.find((s) => s.id === sectionId)?.title;
	if (fromOutline) return fromOutline;
	return chat.paper?.sections?.[sectionId]?.title || sectionId;
}

function findMessageSectionInPaper(chat: ChatRecord, messageId: string): string | undefined {
	const sections = chat.paper?.sections;
	if (!sections || !messageId) return undefined;
	for (const [secId, thread] of Object.entries(sections)) {
		if (thread.messages.some((m) => m.id === messageId)) return secId;
	}
	return undefined;
}

function chatKindLabelZh(kind: string | undefined): string {
	switch (kind) {
		case "practice":
			return "练习";
		case "paper":
			return "论文精读";
		default:
			return "教学";
	}
}

interface SyncManagedNoteExtraMeta {
	lhType?: ObsidianNoteType;
	title?: string;
	weakPoints?: ObsidianManifestWeakPoint[];
	atomicNodeIds?: string[];
	practiceLinks?: ObsidianManifestPracticeLink[];
	sectionCount?: number;
	hasWeakPoint?: boolean;
}

function resolveCanvasRelPath(
	lhId: string,
	desiredRelPath: string,
	uniqueHint: string,
	manifest: ObsidianSyncManifest,
	usedCanvasPaths: Set<string>,
	vfs: VaultTargetFS,
): string {
	const isAvailable = (rel: string): boolean => {
		if (usedCanvasPaths.has(rel)) return false;
		if (!vfs.exists(rel)) return true;
		return manifest.canvases?.[lhId]?.relativePath === rel;
	};

	if (isAvailable(desiredRelPath)) {
		usedCanvasPaths.add(desiredRelPath);
		return desiredRelPath;
	}
	const stem = desiredRelPath.replace(/\.canvas$/i, "");
	const shortCandidate = `${stem}-${uniqueHint.slice(0, 6)}.canvas`;
	if (isAvailable(shortCandidate)) {
		usedCanvasPaths.add(shortCandidate);
		return shortCandidate;
	}
	let counter = 2;
	while (true) {
		const candidate = `${stem}-${uniqueHint.slice(0, 6)}-${counter}.canvas`;
		if (isAvailable(candidate)) {
			usedCanvasPaths.add(candidate);
			return candidate;
		}
		counter++;
	}
}

function syncManagedCanvasFile(params: {
	lhId: string;
	title: string;
	folderId: string | null;
	desiredRelPath: string;
	lhMirrorPath: string;
	document: JsonCanvasDocument;
	manifest: ObsidianSyncManifest;
	vfs: VaultTargetFS;
	vacatedDirs: Set<string>;
	created: ObsidianSyncItem[];
	updated: ObsidianSyncItem[];
	skipped: ObsidianSyncItem[];
}): boolean {
	const {
		lhId,
		title,
		folderId,
		desiredRelPath,
		lhMirrorPath,
		document,
		manifest,
		vfs,
		vacatedDirs,
		created,
		updated,
		skipped,
	} = params;
	manifest.canvases ??= {};
	const prev = manifest.canvases[lhId];
	const serialized = `${JSON.stringify(document, null, "\t")}\n`;
	const newHash = sha256(serialized);

	if (vfs.exists(desiredRelPath)) {
		let diskHash: string | null = null;
		try {
			diskHash = sha256(vfs.readUtf8(desiredRelPath));
		} catch {
			diskHash = null;
		}
		if (
			prev &&
			prev.relativePath === desiredRelPath &&
			prev.contentHash === newHash &&
			diskHash === newHash &&
			prev.lhMirrorPath === lhMirrorPath &&
			prev.folderId === folderId
		) {
			skipped.push({ lhId, title, relativePath: desiredRelPath });
			return false;
		}
	}

	vfs.writeUtf8(desiredRelPath, serialized);

	if (prev && prev.relativePath !== desiredRelPath) {
		if (vfs.exists(prev.relativePath)) {
			vfs.unlink(prev.relativePath);
			vacatedDirs.add(path.posix.dirname(prev.relativePath));
		}
	}

	manifest.canvases[lhId] = {
		lhId,
		relativePath: desiredRelPath,
		contentHash: newHash,
		folderId,
		lhMirrorPath,
	};
	if (prev) {
		updated.push({ lhId, title, relativePath: desiredRelPath });
	} else {
		created.push({ lhId, title, relativePath: desiredRelPath });
	}
	return true;
}

function removeManagedCanvasFile(params: {
	lhId: string;
	manifest: ObsidianSyncManifest;
	vfs: VaultTargetFS;
	vacatedDirs: Set<string>;
}): boolean {
	const { lhId, manifest, vfs, vacatedDirs } = params;
	const entry = manifest.canvases?.[lhId];
	if (!entry) return false;
	if (vfs.exists(entry.relativePath)) {
		try {
			vfs.unlink(entry.relativePath);
			vacatedDirs.add(path.posix.dirname(entry.relativePath));
		} catch {
			// ignore
		}
	}
	delete manifest.canvases![lhId];
	return true;
}

function deriveTeachPlanPropLinks(
	chat: ChatRecord,
	associatedNodes: readonly GraphNode[],
): Map<string, string> {
	const out = new Map<string, string>();
	if (!chat.tree || chat.tree.nodes.length === 0) return out;
	const validPlanIds = new Set(chat.tree.nodes.map((n) => n.id));
	const taggedPlanAtMsg = new Map<string, string>();

	for (const m of chat.messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const [ci, block] of m.content.entries()) {
			if (block.type !== "toolCall") continue;
			const annotation = readPluginQuestionMessageAnnotation(m, ci);
			const isTeachCheck =
				annotation.status !== "absent"
					? annotation.status === "posed" && annotation.snapshot.variant === "teach"
					: block.name === "quiz" || block.name === "explain";
			if (!isTeachCheck) continue;
			const input = annotation.status === "posed" ? annotation.snapshot.input : block.arguments;
			const nodeId = (input as { nodeId?: unknown } | undefined)?.nodeId;
			if (typeof nodeId === "string" && validPlanIds.has(nodeId)) {
				taggedPlanAtMsg.set(m.id, nodeId);
			}
		}
	}

	// Propagate backwards across assistant prose leading into each check, and forward for trailing prose
	const msgPlanMap = new Map<string, string>();
	let nextStage: string | undefined;
	for (let i = chat.messages.length - 1; i >= 0; i--) {
		const m = chat.messages[i]!;
		if (m.role !== "assistant") continue;
		const explicit = taggedPlanAtMsg.get(m.id);
		if (explicit) nextStage = explicit;
		if (nextStage) msgPlanMap.set(m.id, nextStage);
	}
	let prevStage: string | undefined;
	for (const m of chat.messages) {
		if (m.role !== "assistant") continue;
		const explicit = taggedPlanAtMsg.get(m.id);
		if (explicit) prevStage = explicit;
		if (!msgPlanMap.has(m.id) && prevStage) {
			msgPlanMap.set(m.id, prevStage);
		}
	}

	for (const node of associatedNodes) {
		for (const pt of node.provenance) {
			if (pt.chatId !== chat.id || !pt.messageId) continue;
			const stageId = msgPlanMap.get(pt.messageId);
			if (stageId) {
				out.set(node.id, stageId);
				break;
			}
		}
	}
	return out;
}

function syncManagedNoteFile(params: {
	lhId: string;
	lhType: ObsidianNoteType;
	title: string;
	folderId: string | null;
	folderLabel: string;
	updatedAt: string;
	resolution: SyncNoteTargetResolution;
	managedBody: string;
	tags: string[];
	aliases?: string[];
	folders?: string[];
	sources?: string[];
	deepenStatus?: "basic" | "deepened";
	manifestMeta?: SyncManagedNoteExtraMeta;
	forceSet: ReadonlySet<string>;
	manifest: ObsidianSyncManifest;
	vaultIndex: VaultMarkdownIndex;
	vfs: VaultTargetFS;
	vacatedDirs: Set<string>;
	created: ObsidianSyncItem[];
	updated: ObsidianSyncItem[];
	skipped: ObsidianSyncItem[];
	conflicts: ObsidianSyncConflict[];
}): boolean {
	const {
		lhId,
		lhType,
		title,
		folderId,
		folderLabel,
		updatedAt,
		resolution,
		managedBody,
		tags,
		aliases,
		folders,
		sources,
		deepenStatus,
		manifestMeta,
		forceSet,
		manifest,
		vaultIndex,
		vfs,
		vacatedDirs,
		created,
		updated,
		skipped,
		conflicts,
	} = params;

	const { actualRelPath, targetRelPath, desiredMirrorRelPath } = resolution;
	const manifestEntry = manifest.entries[lhId];
	const prevLhMirrorPath = manifestEntry?.lhMirrorPath ?? manifestEntry?.relativePath;
	const lhSideChanged =
		!manifestEntry ||
		manifestEntry.folderId !== folderId ||
		prevLhMirrorPath !== desiredMirrorRelPath;

	const newManagedHash = sha256(managedBody);
	const existsOnDisk = Boolean(actualRelPath && vfs.exists(actualRelPath));

	if (existsOnDisk && actualRelPath) {
		const rawDisk = vfs.readUtf8(actualRelPath);
		const parsed = parseObsidianMarkdown(rawDisk);
		const diskManagedHash = parsed.managedBody !== null ? sha256(parsed.managedBody) : null;

		if (
			manifestEntry &&
			diskManagedHash !== null &&
			diskManagedHash !== manifestEntry.managedHash &&
			!forceSet.has(lhId)
		) {
			let manifestUpdated = false;
			if (lhSideChanged && actualRelPath !== targetRelPath) {
				vfs.writeUtf8(targetRelPath, rawDisk);
				vfs.unlink(actualRelPath);
				vacatedDirs.add(path.posix.dirname(actualRelPath));
				vaultIndex.allDiskMdPaths.delete(actualRelPath);
				vaultIndex.allDiskMdPaths.add(targetRelPath);
				vaultIndex.diskLhIdByPath.delete(actualRelPath);
				vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
				vaultIndex.diskByLhId.set(lhId, targetRelPath);
				manifest.entries[lhId] = {
					...manifestEntry,
					...manifestMeta,
					relativePath: targetRelPath,
					lhMirrorPath: desiredMirrorRelPath,
					folderId,
				};
				manifestUpdated = true;
			}
			conflicts.push({
				lhId,
				title,
				relativePath: targetRelPath,
				reason: "检测到托管区内容在 Obsidian 中被手动修改",
			});
			return manifestUpdated;
		}

		if (
			!forceSet.has(lhId) &&
			diskManagedHash === newManagedHash &&
			actualRelPath === targetRelPath &&
			manifestEntry?.lhMirrorPath === desiredMirrorRelPath &&
			manifestEntry?.relativePath === targetRelPath
		) {
			// Still backfill lightweight manifest metadata if absent without touching disk
			let metaBackfilled = false;
			if (manifestEntry && manifestMeta) {
				const needsBackfill =
					manifestEntry.lhType !== manifestMeta.lhType ||
					manifestEntry.title !== manifestMeta.title ||
					JSON.stringify(manifestEntry.weakPoints ?? []) !== JSON.stringify(manifestMeta.weakPoints ?? []) ||
					JSON.stringify(manifestEntry.atomicNodeIds ?? []) !== JSON.stringify(manifestMeta.atomicNodeIds ?? []) ||
					JSON.stringify(manifestEntry.practiceLinks ?? []) !== JSON.stringify(manifestMeta.practiceLinks ?? []) ||
					manifestEntry.sectionCount !== manifestMeta.sectionCount;
				if (needsBackfill) {
					manifest.entries[lhId] = { ...manifestEntry, ...manifestMeta };
					metaBackfilled = true;
				}
			}
			skipped.push({ lhId, title, relativePath: targetRelPath });
			return metaBackfilled;
		}

		const nextContent = composeObsidianNote({
			controlledFrontmatter: {
				lh_id: lhId,
				lh_type: lhType,
				lh_source: "LearnHarness",
				lh_title: title,
				lh_folder: folderLabel,
				lh_updated_at: updatedAt,
				lh_managed_hash: newManagedHash,
				tags,
				...(aliases !== undefined ? { aliases } : {}),
				...(folders !== undefined ? { folders } : {}),
				...(sources !== undefined ? { sources } : {}),
				...(deepenStatus !== undefined ? { deepen_status: deepenStatus } : {}),
			},
			managedBody,
			existing: parsed,
		});

		vfs.writeUtf8(targetRelPath, nextContent);
		if (actualRelPath !== targetRelPath) {
			vfs.unlink(actualRelPath);
			vacatedDirs.add(path.posix.dirname(actualRelPath));
			vaultIndex.allDiskMdPaths.delete(actualRelPath);
			vaultIndex.diskLhIdByPath.delete(actualRelPath);
		}
		vaultIndex.allDiskMdPaths.add(targetRelPath);
		vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
		vaultIndex.diskByLhId.set(lhId, targetRelPath);
		manifest.entries[lhId] = {
			lhId,
			relativePath: targetRelPath,
			lhMirrorPath: desiredMirrorRelPath,
			managedHash: newManagedHash,
			folderId,
			updatedAt,
			lhType,
			title,
			...manifestMeta,
		};
		updated.push({ lhId, title, relativePath: targetRelPath });
		return true;
	}

	const nextContent = composeObsidianNote({
		controlledFrontmatter: {
			lh_id: lhId,
			lh_type: lhType,
			lh_source: "LearnHarness",
			lh_title: title,
			lh_folder: folderLabel,
			lh_updated_at: updatedAt,
			lh_managed_hash: newManagedHash,
			tags,
			...(aliases !== undefined ? { aliases } : {}),
			...(folders !== undefined ? { folders } : {}),
			...(sources !== undefined ? { sources } : {}),
			...(deepenStatus !== undefined ? { deepen_status: deepenStatus } : {}),
		},
		managedBody,
		existing: null,
	});

	vfs.writeUtf8(targetRelPath, nextContent);
	vaultIndex.allDiskMdPaths.add(targetRelPath);
	vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
	vaultIndex.diskByLhId.set(lhId, targetRelPath);
	manifest.entries[lhId] = {
		lhId,
		relativePath: targetRelPath,
		lhMirrorPath: desiredMirrorRelPath,
		managedHash: newManagedHash,
		folderId,
		updatedAt,
		lhType,
		title,
		...manifestMeta,
	};
	created.push({ lhId, title, relativePath: targetRelPath });
	return true;
}

export interface RunObsidianSyncOptions {
	scope?: "all" | "folder" | "chat";
	targetId?: string;
	forceRefreshIds?: string[];
}

export type RunObsidianSyncResult =
	| ObsidianSyncReport
	| { ok: false; status: number; code: string; error: string };

export interface ResolvedObsidianScopedTargets {
	ok: true;
	scope: "all" | "folder" | "chat";
	targetId?: string;
	scopedFolderIds: Set<string> | null;
	targetSummaries: ChatSummary[];
	targetChats: Map<string, ChatRecord>;
	targetChatIdSet: Set<string>;
	targetNotesSourceIdSet: Set<string>;
	targetPracticeInitialInsights: Map<string, ReturnType<typeof extractPracticeInsights>>;
	targetPracticeFolderIds: Set<string>;
	inScopeNodes: GraphNode[];
	nodeFolderIds: (node: GraphNode) => Set<string>;
}

export type ResolveObsidianScopedTargetsResult =
	| ResolvedObsidianScopedTargets
	| { ok: false; status: number; code: string; error: string };

export function resolveObsidianScopedTargets(params: {
	scope: "all" | "folder" | "chat";
	targetId?: string;
	allSummaries: readonly ChatSummary[];
	org: SourceOrganization;
	allSources: readonly NotesSource[];
	graph: { nodes: readonly GraphNode[] };
	getChat: (chatId: string) => ChatRecord | null | undefined;
	loadAllChats?: boolean;
}): ResolveObsidianScopedTargetsResult {
	const scope = params.scope;
	const summaryById = new Map<string, ChatSummary>(params.allSummaries.map((s) => [s.id, s]));
	let targetSummaries = [...params.allSummaries];
	let scopedFolderIds: Set<string> | null = null;

	if (scope === "chat") {
		if (!params.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标会话 ID。" };
		}
		const match = summaryById.get(params.targetId);
		if (!match) {
			return { ok: false, status: 404, code: "chat_not_found", error: "未找到指定的学习会话。" };
		}
		targetSummaries = [match];
	} else if (scope === "folder") {
		if (!params.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标文件夹 ID。" };
		}
		scopedFolderIds = collectFolderSubtreeIds(params.org, params.targetId);
		if (!scopedFolderIds) {
			return { ok: false, status: 404, code: "folder_not_found", error: "未找到指定的文件夹。" };
		}
		targetSummaries = params.allSummaries.filter((s) => {
			const fid = params.org.placements[s.id]?.folderId;
			return Boolean(fid && scopedFolderIds!.has(fid));
		});
	}

	const targetChats = new Map<string, ChatRecord>();
	const shouldLoadTargetChats = scope !== "all" || params.loadAllChats !== false;
	if (shouldLoadTargetChats) {
		for (const summary of targetSummaries) {
			const chat = params.getChat(summary.id);
			if (chat) targetChats.set(summary.id, chat);
		}
	}

	const targetChatIdSet = new Set(targetChats.keys());
	const targetNotesSourceIdSet = new Set<string>();
	if (scopedFolderIds) {
		for (const src of params.allSources) {
			const fid = params.org.placements[src.id]?.folderId;
			if (fid && scopedFolderIds.has(fid)) targetNotesSourceIdSet.add(src.id);
		}
	}

	const targetPracticeInitialInsights = new Map<string, ReturnType<typeof extractPracticeInsights>>();
	const targetPracticeFolderIds = new Set<string>();
	for (const chat of targetChats.values()) {
		if (chat.kind === "practice") {
			targetPracticeInitialInsights.set(chat.id, extractPracticeInsights(chat, params.graph.nodes));
			const fid = params.org.placements[chat.id]?.folderId;
			if (fid) targetPracticeFolderIds.add(fid);
		}
	}

	const nodeFolderIds = (node: GraphNode): Set<string> => {
		const fids = new Set<string>();
		for (const pt of node.provenance) {
			const fid = params.org.placements[pt.chatId]?.folderId;
			if (fid) fids.add(fid);
		}
		return fids;
	};

	const inScopeNodes: GraphNode[] =
		scope === "all"
			? [...params.graph.nodes]
			: params.graph.nodes.filter((node) => {
					if (node.provenance.some((pt) => targetChatIdSet.has(pt.chatId) || targetNotesSourceIdSet.has(pt.chatId))) {
						return true;
					}
					for (const insight of targetPracticeInitialInsights.values()) {
						if (insight.contextNodeIds.includes(node.id)) return true;
						if (insight.problems.some((p) => p.targetNodeIds.includes(node.id))) return true;
					}
					const nfids = nodeFolderIds(node);
					for (const pfid of targetPracticeFolderIds) {
						if (nfids.has(pfid)) return true;
					}
					return false;
				});

	inScopeNodes.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

	return {
		ok: true,
		scope,
		...(params.targetId ? { targetId: params.targetId } : {}),
		scopedFolderIds,
		targetSummaries,
		targetChats,
		targetChatIdSet,
		targetNotesSourceIdSet,
		targetPracticeInitialInsights,
		targetPracticeFolderIds,
		inScopeNodes,
		nodeFolderIds,
	};
}

export interface ExportObsidianZipOptions {
	scope?: "all" | "folder" | "chat";
	targetId?: string;
	includePaperPdf?: boolean;
}

export type ExportObsidianZipResult =
	| {
			ok: true;
			zipBytes: Uint8Array;
			filename: string;
			asciiFallbackFilename: string;
			entryCount: number;
	  }
	| { ok: false; status: number; code: string; error: string };

interface ExecuteObsidianExportOptions {
	mode: "vault" | "memory";
	scope?: "all" | "folder" | "chat";
	targetId?: string;
	forceRefreshIds?: string[];
	includePaperPdf?: boolean;
}

type ExecuteObsidianExportResult =
	| {
			ok: true;
			syncReport?: ObsidianSyncReport;
			memoryFiles?: Map<string, Uint8Array>;
			exportLabel?: string;
	  }
	| { ok: false; status: number; code: string; error: string };

export async function runObsidianSync(options: RunObsidianSyncOptions = {}): Promise<RunObsidianSyncResult> {
	const res = await executeObsidianExport({ ...options, mode: "vault" });
	if (!res.ok) return res;
	return res.syncReport!;
}

export async function exportObsidianZip(options: ExportObsidianZipOptions = {}): Promise<ExportObsidianZipResult> {
	const res = await executeObsidianExport({ ...options, mode: "memory" });
	if (!res.ok) return res;
	const entries: ZipArchiveEntry[] = [];
	for (const [relPath, data] of res.memoryFiles!.entries()) {
		entries.push({ path: relPath, data });
	}
	const zipBytes = buildZipArchive(entries, {
		deflateRaw: (data) => new Uint8Array(zlib.deflateRawSync(data)),
	});
	const dateTag = new Date().toISOString().slice(0, 10);
	const scope = options.scope ?? "all";
	const cleanLabel = sanitizeObsidianSegment(res.exportLabel || "Obsidian知识库", "Obsidian");
	const filename = `LearnHarness-${cleanLabel}-${dateTag}.zip`;
	const asciiBase =
		scope === "all"
			? `LearnHarness-Obsidian-all-${dateTag}.zip`
			: `LearnHarness-${scope}-${dateTag}.zip`;
	return {
		ok: true,
		zipBytes,
		filename,
		asciiFallbackFilename: asciiBase,
		entryCount: entries.length,
	};
}

async function executeObsidianExport(options: ExecuteObsidianExportOptions): Promise<ExecuteObsidianExportResult> {
	const scope = options.scope ?? "all";
	const isMemory = options.mode === "memory";
	const { obsidian } = effectiveSettings();
	const effectiveIncludePaperPdf = options.includePaperPdf ?? obsidian.includePaperPdf;

	let validated: { targetDir: string; rootFolder: string; vaultName: string };
	let vfs: VaultTargetFS;
	if (isMemory) {
		validated = { targetDir: "<memory>", rootFolder: "", vaultName: "LearnHarness" };
		vfs = createMemoryVaultTargetFS();
	} else {
		const check = validateObsidianVaultPath(obsidian.vaultPath, obsidian.rootFolder);
		if (!check.ok) {
			return { ok: false, status: check.status, code: check.code, error: check.error };
		}
		validated = { targetDir: check.targetDir, rootFolder: check.rootFolder, vaultName: check.vaultName };
		fs.mkdirSync(validated.targetDir, { recursive: true });
		vfs = createDiskVaultTargetFS(validated.targetDir);
	}

	const org = stores.sourceOrganizationStore.read();
	const rawSummaries = stores.chatStore.listChats();
	const graph = getGraph(stores.graphStore);
	const rawSources = stores.graphStore.readSources();

	const scopedResolution = resolveObsidianScopedTargets({
		scope,
		targetId: options.targetId,
		allSummaries: rawSummaries,
		org,
		allSources: rawSources,
		graph,
		getChat: (id) => stores.chatStore.getChat(id),
	});
	if (!scopedResolution.ok) {
		return scopedResolution;
	}
	const {
		scopedFolderIds,
		targetSummaries,
		targetChats,
		targetChatIdSet,
		targetNotesSourceIdSet,
		targetPracticeInitialInsights,
		targetPracticeFolderIds,
		inScopeNodes,
		nodeFolderIds,
	} = scopedResolution;

	// In self-contained memory/ZIP mode, scope the folder tree, sources, and indexes strictly to the target scope
	// so no out-of-scope wikilinks or empty unrelated folders appear in the exported archive.
	const allSummaries = isMemory && scope !== "all" ? targetSummaries : rawSummaries;
	const allSources =
		isMemory && scope !== "all"
			? rawSources.filter((s) => targetNotesSourceIdSet.has(s.id))
			: rawSources;
	const summaryById = new Map<string, ChatSummary>(allSummaries.map((s) => [s.id, s]));
	const sourcesById = new Map<string, NotesSource>(allSources.map((s) => [s.id, s]));
	const nodesById = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));

	const forceSet = new Set(options.forceRefreshIds ?? []);
	const manifest: ObsidianSyncManifest = isMemory
		? { version: 1, entries: {}, canvases: {} }
		: stores.obsidianManifestStore.read();

	const created: ObsidianSyncItem[] = [];
	const updated: ObsidianSyncItem[] = [];
	const skipped: ObsidianSyncItem[] = [];
	const conflicts: ObsidianSyncConflict[] = [];
	const archived: ObsidianSyncItem[] = [];

	const vaultIndex = vfs.scanMarkdownFiles();
	const usedPaths = new Set<string>(["00-总览索引.md"]);
	const usedCanvasPaths = new Set<string>(["00-全库知识图谱.canvas"]);
	const usedAtomicMirrorPaths = new Set<string>();
	const usedPaperDirs = new Set<string>();
	const vacatedDirs = new Set<string>();
	let manifestChanged = false;
	const syncedAt = new Date().toISOString();
	const toVaultFilePath = (relWithExt: string): string =>
		validated.rootFolder ? `${validated.rootFolder}/${relWithExt}` : relWithExt;

	// ── Active non-empty LearnHarness folder hierarchy ──────────────────────
	const activeFoldersByPath = new Map<string, FolderMeta>();
	const directChatsByFolderPath = new Map<string, ChatSummary[]>();
	const directSourcesByFolderPath = new Map<string, NotesSource[]>();

	const registerFolderChain = (chain: readonly FolderMeta[]) => {
		for (const meta of chain) {
			if (!activeFoldersByPath.has(meta.folderPath)) {
				activeFoldersByPath.set(meta.folderPath, meta);
				usedPaths.add(`${meta.folderPath}/_索引.md`);
			}
		}
	};

	for (const s of allSummaries) {
		const resolved = sourceFolderLabel(org, s.id);
		registerFolderChain(resolved.chain);
		const list = directChatsByFolderPath.get(resolved.folderPath) ?? [];
		list.push(s);
		directChatsByFolderPath.set(resolved.folderPath, list);
	}

	const sourceIdsInGraph = new Set<string>();
	for (const node of graph.nodes) {
		for (const pt of node.provenance) sourceIdsInGraph.add(pt.chatId);
	}
	for (const src of allSources) {
		if (!sourceIdsInGraph.has(src.id)) continue;
		const resolved = sourceFolderLabel(org, src.id);
		registerFolderChain(resolved.chain);
		const list = directSourcesByFolderPath.get(resolved.folderPath) ?? [];
		list.push(src);
		directSourcesByFolderPath.set(resolved.folderPath, list);
	}

	// ── Target chats already loaded in resolveObsidianScopedTargets ──

	// ── Phase 0a: Pre-resolve learning record target paths ──────────────────
	interface PlannedSectionedPaper {
		kind: "sectioned-paper";
		chat: ChatRecord;
		title: string;
		folderId: string | null;
		folderLabel: string;
		paperData: LoadedPaperExportData;
		overviewRes: SyncNoteTargetResolution;
		actualPaperDirRel: string;
		plan: ReturnType<typeof planSectionedPaperExport>;
		sectionResolutions: Map<string, SyncNoteTargetResolution>;
		sectionRelPaths: Map<string, string>;
		bilingualRes: SyncNoteTargetResolution | null;
		canvasRelPath?: string | null;
	}
	interface PlannedStandardChat {
		kind: "standard";
		chat: ChatRecord;
		title: string;
		folderId: string | null;
		folderLabel: string;
		resolution: SyncNoteTargetResolution;
		canvasRelPath?: string | null;
	}
	const plannedChats: Array<PlannedSectionedPaper | PlannedStandardChat> = [];

	// Seed resolved paths from existing Vault files on disk
	const resolvedPathByLhId = new Map<string, string>(vaultIndex.diskByLhId);

	for (const summary of targetSummaries) {
		const chat = targetChats.get(summary.id);
		if (!chat) continue;
		const title = org.placements[chat.id]?.name || chat.title || chat.id;
		const { folderId, segments } = resolveFolderSegments(org, chat.id);
		const folderLabel = segments.join("/");
		const baseName = sanitizeObsidianSegment(title, chat.id);

		if (chat.kind === "paper" && chat.paper && isPaperSectionThreadsEnabled(chat.paper)) {
			const paperData = await loadServerPaperExportData(chat, effectiveIncludePaperPdf);
			const desiredPaperDirRel = resolveDeterministicPaperDirRel(
				segments,
				baseName,
				chat.id,
				usedPaperDirs,
				vaultIndex,
				vfs,
			);
			usedPaperDirs.add(desiredPaperDirRel);
			const desiredPaperSegments = desiredPaperDirRel.split("/");

			const overviewLhId = `chat:${chat.id}`;
			const overviewRes = resolveNoteTarget({
				lhId: overviewLhId,
				folderId,
				desiredMirrorRelPath: `${desiredPaperDirRel}/00-论文总览.md`,
				preferredBaseSegments: desiredPaperSegments,
				preferredFileBase: "00-论文总览",
				uniqueHint: chat.id,
				manifest,
				vaultIndex,
				usedPaths,
				vfs,
			});
			resolvedPathByLhId.set(overviewLhId, overviewRes.targetRelPath);

			const actualPaperDirRel = path.posix.dirname(overviewRes.targetRelPath);
			const actualPaperSegments = actualPaperDirRel.split("/");

			const plan = planSectionedPaperExport(chat.paper, title);
			const sectionResolutions = new Map<string, SyncNoteTargetResolution>();
			const sectionRelPaths = new Map<string, string>();
			for (const sec of plan.exportableSections) {
				const secLhId = `chat:${chat.id}:sec:${sec.id}`;
				const res = resolveNoteTarget({
					lhId: secLhId,
					folderId,
					desiredMirrorRelPath: `${desiredPaperDirRel}/${sec.fileBaseName}.md`,
					preferredBaseSegments: actualPaperSegments,
					preferredFileBase: sec.fileBaseName,
					uniqueHint: sec.id,
					manifest,
					vaultIndex,
					usedPaths,
					vfs,
				});
				sectionResolutions.set(sec.id, res);
				sectionRelPaths.set(sec.id, res.targetRelPath);
				resolvedPathByLhId.set(secLhId, res.targetRelPath);
			}

			const hasBilingual =
				paperData.paragraphs.length > 0 ||
				(chat.sideChats ?? []).some((sc) => sc.anchor.sourceType === "paper" && sc.messages.length > 0) ||
				Boolean(chat.paper.artifacts);
			const bilingualLhId = `chat:${chat.id}:bilingual`;
			const bilingualRes = hasBilingual
				? resolveNoteTarget({
						lhId: bilingualLhId,
						folderId,
						desiredMirrorRelPath: `${desiredPaperDirRel}/原文与双语对照.md`,
						preferredBaseSegments: actualPaperSegments,
						preferredFileBase: "原文与双语对照",
						uniqueHint: chat.id,
						manifest,
						vaultIndex,
						usedPaths,
						vfs,
					})
				: null;
			if (bilingualRes) {
				resolvedPathByLhId.set(bilingualLhId, bilingualRes.targetRelPath);
			}

			plannedChats.push({
				kind: "sectioned-paper",
				chat,
				title,
				folderId,
				folderLabel,
				paperData,
				overviewRes,
				actualPaperDirRel,
				plan,
				sectionResolutions,
				sectionRelPaths,
				bilingualRes,
			});
			continue;
		}

		const lhId = `chat:${chat.id}`;
		const desiredMirrorRelPath = resolveDeterministicRelPath(
			segments,
			baseName,
			chat.id,
			lhId,
			usedPaths,
			vaultIndex,
		);
		const resolution = resolveNoteTarget({
			lhId,
			folderId,
			desiredMirrorRelPath,
			preferredBaseSegments: segments,
			preferredFileBase: baseName,
			uniqueHint: chat.id,
			manifest,
			vaultIndex,
			usedPaths,
			vfs,
		});
		resolvedPathByLhId.set(lhId, resolution.targetRelPath);
		plannedChats.push({
			kind: "standard",
			chat,
			title,
			folderId,
			folderLabel,
			resolution,
		});
	}

	// ── Phase 0b: In-scope atomic notes resolved above; pre-resolve their Vault paths ──

	const atomicNoteResolutions = new Map<string, SyncNoteTargetResolution>();
	const atomicNotePathById = new Map<string, string>();
	for (const node of graph.nodes) {
		const existingRel = vaultIndex.diskByLhId.get(`node:${node.id}`);
		if (existingRel) atomicNotePathById.set(node.id, stripMdExt(existingRel));
	}

	for (const node of inScopeNodes) {
		const lhId = `node:${node.id}`;
		const baseName = sanitizeObsidianSegment(node.name, node.id);
		const hint = node.id.replace(/^n_/, "") || node.id;
		const desiredMirrorRelPath = resolveDeterministicRelPath(
			["原子笔记"],
			baseName,
			hint,
			lhId,
			usedAtomicMirrorPaths,
			vaultIndex,
		);
		usedAtomicMirrorPaths.add(desiredMirrorRelPath);
		const res = resolveNoteTarget({
			lhId,
			folderId: null,
			desiredMirrorRelPath,
			preferredBaseSegments: ["原子笔记"],
			preferredFileBase: baseName,
			uniqueHint: hint,
			manifest,
			vaultIndex,
			usedPaths,
			vfs,
		});
		atomicNoteResolutions.set(node.id, res);
		atomicNotePathById.set(node.id, stripMdExt(res.targetRelPath));
		resolvedPathByLhId.set(lhId, res.targetRelPath);
	}

	// Pre-resolve Tier-3 local canvas paths for planned teach & paper chats so Phase 1 can mount wikilinks
	const hasAnyAssociatedMaterializedNode = (chatId: string): boolean =>
		graph.nodes.some((n) => atomicNotePathById.has(n.id) && n.provenance.some((pt) => pt.chatId === chatId));

	for (const planned of plannedChats) {
		if (planned.kind === "sectioned-paper") {
			const hasContent =
				Boolean(planned.chat.paper?.outline?.sections.length) ||
				planned.plan.exportableSections.length > 0 ||
				Boolean(planned.plan.overviewThread?.messages.length) ||
				Boolean(planned.plan.synthesisThread?.messages.length) ||
				hasAnyAssociatedMaterializedNode(planned.chat.id);
			planned.canvasRelPath = hasContent
				? resolveCanvasRelPath(
						`canvas:chat:${planned.chat.id}`,
						`${planned.actualPaperDirRel}/00-论文知识图谱.canvas`,
						planned.chat.id,
						manifest,
						usedCanvasPaths,
						vfs,
					)
				: null;
		} else if (planned.chat.kind !== "practice") {
			const isLegacyPaper = planned.chat.kind === "paper";
			const hasContent = isLegacyPaper
				? Boolean(planned.chat.paper?.outline?.sections.length) || hasAnyAssociatedMaterializedNode(planned.chat.id)
				: Boolean(planned.chat.tree && planned.chat.tree.nodes.length > 0) || hasAnyAssociatedMaterializedNode(planned.chat.id);
			if (hasContent) {
				const base = stripMdExt(planned.resolution.targetRelPath);
				planned.canvasRelPath = resolveCanvasRelPath(
					`canvas:chat:${planned.chat.id}`,
					`${base}-知识图谱.canvas`,
					planned.chat.id,
					manifest,
					usedCanvasPaths,
					vfs,
				);
			} else {
				planned.canvasRelPath = null;
			}
		}
	}

	// Helper to compute associated atomic notes for a chat (for top section of learning records)
	const buildAssociatedAtomicNotesForChat = (chat: ChatRecord): ObsidianAssociatedAtomicNote[] => {
		const result: ObsidianAssociatedAtomicNote[] = [];
		const seen = new Set<string>();
		const pushNode = (node: GraphNode, roleLabel?: string) => {
			if (seen.has(node.id)) return;
			const notePath = atomicNotePathById.get(node.id);
			if (!notePath) return;
			seen.add(node.id);
			result.push({
				nodeId: node.id,
				name: node.name,
				notePath,
				statement: node.statement,
				...(roleLabel ? { roleLabel } : {}),
			});
		};

		if (chat.kind === "practice") {
			const insight = targetPracticeInitialInsights.get(chat.id);
			const directTargetSet = new Set<string>();
			const contextSet = new Set<string>(insight?.contextNodeIds ?? []);
			for (const p of insight?.problems ?? []) {
				for (const tid of p.targetNodeIds) directTargetSet.add(tid);
			}
			const chatFid = org.placements[chat.id]?.folderId ?? null;
			for (const node of graph.nodes) {
				if (directTargetSet.has(node.id)) {
					pushNode(node, "目标练习命题");
				} else if (contextSet.has(node.id)) {
					pushNode(node, "练习选定命题");
				} else if (chatFid !== null && nodeFolderIds(node).has(chatFid)) {
					pushNode(node, "同主题命题");
				}
			}
		} else {
			for (const node of graph.nodes) {
				if (node.provenance.some((pt) => pt.chatId === chat.id)) {
					pushNode(node);
				}
			}
		}
		return result.sort((a, b) => a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId));
	};

	// Track rendered Markdown & weak points for Phase 2 & Phase 3
	const renderedMarkdownByLhId = new Map<string, string>();
	interface SyncedWeakPointInfo {
		lhId: string;
		chatId: string;
		sessionTitle: string;
		sessionNotePath: string;
		kindLabel: string;
		folderId: string | null;
		folderPath: string;
		targetNotePath: string;
		anchorId: string;
		reason: string;
		label: string;
		sourceMessageId?: string;
		sectionId?: string;
		atomicNodeIds: string[];
	}
	const targetWeakPoints: SyncedWeakPointInfo[] = [];
	const targetPracticeFullInsights = new Map<string, { chat: ChatRecord; notePath: string; folderId: string | null; insights: ReturnType<typeof extractPracticeInsights> }>();
	const prevChatFolderById = new Map<string, string | null>();
	for (const chat of targetChats.values()) {
		const prev = manifest.entries[`chat:${chat.id}`];
		if (prev) prevChatFolderById.set(chat.id, prev.folderId);
	}

	// ── Phase 1: Render & Sync Target Learning Records ──────────────────────
	for (const planned of plannedChats) {
		if (planned.kind === "sectioned-paper") {
			const { chat, title, folderId, folderLabel, paperData, overviewRes, sectionResolutions, sectionRelPaths, bilingualRes } = planned;
			const associatedAll = buildAssociatedAtomicNotesForChat(chat);
			const associatedBySection = new Map<string, ObsidianAssociatedAtomicNote[]>();
			for (const sec of planned.plan.exportableSections) {
				const secMsgIds = new Set(sec.thread.messages.map((m) => m.id));
				const secNodes: ObsidianAssociatedAtomicNote[] = [];
				for (const node of graph.nodes) {
					const matchesSec = node.provenance.some(
						(pt) =>
							pt.chatId === chat.id &&
							(pt.sectionId === sec.id || (!pt.sectionId && pt.messageId && secMsgIds.has(pt.messageId))),
					);
					if (matchesSec) {
						const np = atomicNotePathById.get(node.id);
						if (np) {
							secNodes.push({
								nodeId: node.id,
								name: node.name,
								notePath: np,
								statement: node.statement,
							});
						}
					}
				}
				if (secNodes.length > 0) {
					secNodes.sort((a, b) => a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId));
					associatedBySection.set(sec.id, secNodes);
				}
			}

			const bundle = renderSectionedPaperBundle({
				chat,
				title,
				folderPath: folderLabel,
				paperDirRel: planned.actualPaperDirRel,
				overviewRelPath: overviewRes.targetRelPath,
				bilingualRelPath: bilingualRes?.targetRelPath ?? null,
				sectionRelPaths,
				paragraphs: paperData.paragraphs,
				translations: paperData.translations,
				bilingual: paperData.bilingual,
				pageCount: paperData.pageCount,
				figures: paperData.figures,
				figureFilenameByPath: paperData.figureFilenameByPath,
				decorativePaths: paperData.decorativePaths,
				pdfAssetFilename: paperData.pdfAssetFilename,
				pdfDisplayName: paperData.pdfDisplayName,
				resolveDemoKits: resolveOfflineKitBundles,
				associatedAtomicNotes: associatedAll,
				associatedAtomicNotesBySection: associatedBySection,
				canvasPath: planned.canvasRelPath ?? null,
			});

			const overviewOwnWeakPoints: ObsidianWeakPoint[] = [];
			// Overview/synthesis weak points are those originating in overviewThread or synthesisThread messages; section notes own theirs.
			const overviewThreadMsgs = planned.plan.overviewThread?.messages ?? [];
			const synthesisThreadMsgs = planned.plan.synthesisThread?.messages ?? [];
			const overviewMsgSet = new Set([...overviewThreadMsgs, ...synthesisThreadMsgs].map((m) => m.id));
			for (const w of bundle.overview.weakPoints) {
				if (w.sourceMessageId && overviewMsgSet.has(w.sourceMessageId)) {
					overviewOwnWeakPoints.push(w);
				}
			}

			const overviewPathNoExt = stripMdExt(overviewRes.targetRelPath);
			renderedMarkdownByLhId.set(bundle.overview.lhId, bundle.overview.markdown);
			for (const w of overviewOwnWeakPoints) {
				const secId = planned.plan.overviewThread?.messages.some((m) => m.id === w.sourceMessageId)
					? "overview"
					: "synthesis";
				targetWeakPoints.push({
					lhId: bundle.overview.lhId,
					chatId: chat.id,
					sessionTitle: title,
					sessionNotePath: overviewPathNoExt,
					kindLabel: "论文精读",
					folderId,
					folderPath: folderLabel,
					targetNotePath: overviewPathNoExt,
					anchorId: w.anchorId,
					reason: w.reason,
					label: w.label,
					sourceMessageId: w.sourceMessageId,
					sectionId: secId,
					atomicNodeIds: associatedAll.map((a) => a.nodeId),
				});
			}

			let wroteAny = false;
			if (
				syncManagedNoteFile({
					lhId: bundle.overview.lhId,
					lhType: "paper",
					title: bundle.overview.title,
					folderId,
					folderLabel,
					updatedAt: bundle.overview.updatedAt,
					resolution: overviewRes,
					managedBody: bundle.overview.markdown,
					tags: bundle.overview.tags,
					manifestMeta: {
						lhType: "paper",
						title: bundle.overview.title,
						weakPoints: overviewOwnWeakPoints.map((w) => ({
							anchorId: w.anchorId,
							label: w.label,
							reason: w.reason,
						})),
						atomicNodeIds: associatedAll.map((a) => a.nodeId),
						sectionCount: bundle.sections.length,
					},
					forceSet,
					manifest,
					vaultIndex,
					vfs,
					vacatedDirs,
					created,
					updated,
					skipped,
					conflicts,
				})
			) {
				manifestChanged = true;
				wroteAny = true;
			}

			for (const secNote of bundle.sections) {
				const res = sectionResolutions.get(secNote.sectionId)!;
				const secPathNoExt = stripMdExt(res.targetRelPath);
				const secAtomicIds = (associatedBySection.get(secNote.sectionId) ?? []).map((a) => a.nodeId);
				renderedMarkdownByLhId.set(secNote.lhId, secNote.markdown);

				for (const w of secNote.weakPoints) {
					targetWeakPoints.push({
						lhId: secNote.lhId,
						chatId: chat.id,
						sessionTitle: title,
						sessionNotePath: overviewPathNoExt,
						kindLabel: "论文精读",
						folderId,
						folderPath: folderLabel,
						targetNotePath: secPathNoExt,
						anchorId: w.anchorId,
						reason: w.reason,
						label: w.label,
						sourceMessageId: w.sourceMessageId,
						sectionId: secNote.sectionId,
						atomicNodeIds: secAtomicIds.length > 0 ? secAtomicIds : associatedAll.map((a) => a.nodeId),
					});
				}

				if (
					syncManagedNoteFile({
						lhId: secNote.lhId,
						lhType: "paper",
						title: secNote.title,
						folderId,
						folderLabel,
						updatedAt: secNote.updatedAt,
						resolution: res,
						managedBody: secNote.markdown,
						tags: secNote.tags,
						manifestMeta: {
							lhType: "paper",
							title: secNote.title,
							weakPoints: secNote.weakPoints.map((w) => ({
								anchorId: w.anchorId,
								label: w.label,
								reason: w.reason,
							})),
							atomicNodeIds: secAtomicIds,
						},
						forceSet,
						manifest,
						vaultIndex,
						vfs,
						vacatedDirs,
						created,
						updated,
						skipped,
						conflicts,
					})
				) {
					manifestChanged = true;
					wroteAny = true;
				}
			}

			if (bundle.bilingual && bilingualRes) {
				if (
					syncManagedNoteFile({
						lhId: bundle.bilingual.lhId,
						lhType: "paper",
						title: bundle.bilingual.title,
						folderId,
						folderLabel,
						updatedAt: bundle.bilingual.updatedAt,
						resolution: bilingualRes,
						managedBody: bundle.bilingual.markdown,
						tags: bundle.bilingual.tags,
						manifestMeta: {
							lhType: "paper",
							title: bundle.bilingual.title,
						},
						forceSet,
						manifest,
						vaultIndex,
						vfs,
						vacatedDirs,
						created,
						updated,
						skipped,
						conflicts,
					})
				) {
					manifestChanged = true;
					wroteAny = true;
				}
			}

			if (wroteAny || bundle.assets.length > 0 || paperData.assets.length > 0) {
				materializeAssets(vfs, [...bundle.assets, ...paperData.assets]);
			}
			continue;
		}

		// Standard teach / practice / legacy single-stream paper session
		const { chat, title, folderId, folderLabel, resolution } = planned;
		const lhId = `chat:${chat.id}`;
		let legacyPaperCtx: LegacyPaperContext | undefined;
		let legacyPaperAssets: ObsidianAssetFile[] = [];
		if (chat.kind === "paper" && chat.paper) {
			const paperData = await loadServerPaperExportData(chat, effectiveIncludePaperPdf);
			legacyPaperAssets = paperData.assets;
			legacyPaperCtx = {
				paragraphs: paperData.paragraphs,
				translations: paperData.translations,
				bilingual: paperData.bilingual,
				figures: paperData.figures,
				figureFilenameByPath: paperData.figureFilenameByPath,
				decorativePaths: paperData.decorativePaths,
				pdfAssetFilename: paperData.pdfAssetFilename,
				pdfDisplayName: paperData.pdfDisplayName,
				pageCount: paperData.pageCount,
			};
		}

		const associatedAll = buildAssociatedAtomicNotesForChat(chat);
		const rendered = renderObsidianLearningRecord(chat, {
			title,
			folderPath: folderLabel,
			resolveDemoKits: resolveOfflineKitBundles,
			associatedAtomicNotes: associatedAll,
			canvasPath: planned.canvasRelPath ?? null,
			...(legacyPaperCtx ? { paperContext: legacyPaperCtx } : {}),
		});

		const chatPathNoExt = stripMdExt(resolution.targetRelPath);
		renderedMarkdownByLhId.set(lhId, rendered.markdown);

		let practiceLinksCache: ObsidianManifestPracticeLink[] | undefined;
		if (chat.kind === "practice") {
			const fullInsights = extractPracticeInsights(chat, graph.nodes, rendered.weakPoints);
			targetPracticeFullInsights.set(chat.id, {
				chat,
				notePath: chatPathNoExt,
				folderId,
				insights: fullInsights,
			});
			practiceLinksCache = [];
			for (const prob of fullInsights.problems) {
				const directIds = new Set<string>(
					prob.targetNodeIds.length > 0 ? prob.targetNodeIds : fullInsights.contextNodeIds,
				);
				for (const nid of directIds) {
					practiceLinksCache.push({
						nodeId: nid,
						problemCallId: prob.problemCallId,
						problemAnchor: prob.problemAnchor,
						statement: prob.statement,
						mode: prob.mode,
						outcome: prob.outcome,
						verdict: prob.verdict,
						weakAnchor: prob.weakAnchor,
						isDirectTarget: true,
					});
				}
				if (folderId !== null) {
					for (const node of graph.nodes) {
						if (directIds.has(node.id)) continue;
						if (nodeFolderIds(node).has(folderId)) {
							practiceLinksCache.push({
								nodeId: node.id,
								problemCallId: prob.problemCallId,
								problemAnchor: prob.problemAnchor,
								statement: prob.statement,
								mode: prob.mode,
								outcome: prob.outcome,
								verdict: prob.verdict,
								weakAnchor: prob.weakAnchor,
								isDirectTarget: false,
							});
						}
					}
				}
			}
		}

		for (const w of rendered.weakPoints) {
			targetWeakPoints.push({
				lhId,
				chatId: chat.id,
				sessionTitle: title,
				sessionNotePath: chatPathNoExt,
				kindLabel: chatKindLabelZh(chat.kind),
				folderId,
				folderPath: folderLabel,
				targetNotePath: chatPathNoExt,
				anchorId: w.anchorId,
				reason: w.reason,
				label: w.label,
				sourceMessageId: w.sourceMessageId,
				atomicNodeIds: associatedAll.map((a) => a.nodeId),
			});
		}

		const changed = syncManagedNoteFile({
			lhId,
			lhType: (chat.kind ?? "teach") as ChatKind,
			title,
			folderId,
			folderLabel,
			updatedAt: chat.updatedAt,
			resolution,
			managedBody: rendered.markdown,
			tags: rendered.tags,
			manifestMeta: {
				lhType: (chat.kind ?? "teach") as ChatKind,
				title,
				weakPoints: rendered.weakPoints.map((w) => ({
					anchorId: w.anchorId,
					label: w.label,
					reason: w.reason,
				})),
				atomicNodeIds: associatedAll.map((a) => a.nodeId),
				...(practiceLinksCache ? { practiceLinks: practiceLinksCache } : {}),
			},
			forceSet,
			manifest,
			vaultIndex,
			vfs,
			vacatedDirs,
			created,
			updated,
			skipped,
			conflicts,
		});
		if (changed) {
			manifestChanged = true;
		}
		if (changed || rendered.assets.length > 0 || legacyPaperAssets.length > 0) {
			materializeAssets(vfs, [...rendered.assets, ...legacyPaperAssets]);
		}
	}

	// ── Determine affected folders & which folders exist in Vault ───────────
	const affectedFolderPaths = new Set<string>();
	const affectedOldFolderIds = new Set<string | null>();

	if (scope === "all") {
		for (const fp of activeFoldersByPath.keys()) affectedFolderPaths.add(fp);
		for (const entry of Object.values(manifest.entries)) {
			if (entry.lhId.startsWith("index:folder:") || entry.lhId === "index:uncategorized") {
				affectedOldFolderIds.add(entry.folderId);
			}
		}
	} else {
		for (const chat of targetChats.values()) {
			const prevFolderId = prevChatFolderById.get(chat.id);
			if (prevFolderId !== undefined && prevFolderId !== (org.placements[chat.id]?.folderId ?? null)) {
				affectedOldFolderIds.add(prevFolderId);
				const prevChain = resolveFolderChain(org, prevFolderId);
				for (const m of prevChain.chain) affectedFolderPaths.add(m.folderPath);
			}
			const curChain = sourceFolderLabel(org, chat.id).chain;
			for (const m of curChain) affectedFolderPaths.add(m.folderPath);
		}
		if (scopedFolderIds) {
			for (const fid of scopedFolderIds) {
				const chain = resolveFolderChain(org, fid).chain;
				for (const m of chain) affectedFolderPaths.add(m.folderPath);
			}
		}
	}

	// Clean up stale _索引.md for LearnHarness folders that became empty
	const allIndexEntries = Object.values(manifest.entries).filter(
		(e) => e.lhId.startsWith("index:folder:") || e.lhId === "index:uncategorized",
	);
	const activeIndexLhIds = new Set(Array.from(activeFoldersByPath.values()).map((m) => m.indexLhId));
	for (const entry of allIndexEntries) {
		if (activeIndexLhIds.has(entry.lhId)) continue;
		if (scope !== "all" && !affectedOldFolderIds.has(entry.folderId)) continue;
		const rel = vaultIndex.diskByLhId.get(entry.lhId) ?? entry.relativePath;
		const abs = fromPosixRel(validated.targetDir, rel);
		if (!fs.existsSync(abs)) {
			delete manifest.entries[entry.lhId];
			manifestChanged = true;
			continue;
		}
		const rawDisk = fs.readFileSync(abs, "utf-8");
		if (isUnmodifiedGeneratedIndexFile(rawDisk, entry.managedHash)) {
			fs.unlinkSync(abs);
			vacatedDirs.add(path.dirname(abs));
			vaultIndex.allDiskMdPaths.delete(rel);
			vaultIndex.diskLhIdByPath.delete(rel);
			vaultIndex.diskByLhId.delete(entry.lhId);
			delete manifest.entries[entry.lhId];
			manifestChanged = true;
		} else if (scope === "all") {
			const parsed = parseObsidianMarkdown(rawDisk);
			if (parsed.frontmatter.lh_archived !== true) {
				writeFileAtomicSync(abs, markObsidianNoteArchived(rawDisk, syncedAt));
				entry.archivedAt = syncedAt;
				manifestChanged = true;
			}
		}
	}

	// Folders materialized in Vault (active & either affected now or already present on disk)
	const syncedFoldersInVault = new Set<string>();
	for (const [fp, meta] of activeFoldersByPath.entries()) {
		if (scope === "all" || affectedFolderPaths.has(fp) || vaultIndex.diskByLhId.has(meta.indexLhId)) {
			syncedFoldersInVault.add(fp);
			continue;
		}
		const chatsHere = directChatsByFolderPath.get(fp) ?? [];
		if (chatsHere.some((c) => resolvedPathByLhId.has(`chat:${c.id}`))) {
			syncedFoldersInVault.add(fp);
		}
	}
	// Ensure ancestor chain of any synced folder is also marked synced
	for (const fp of Array.from(syncedFoldersInVault)) {
		const meta = activeFoldersByPath.get(fp);
		if (meta) {
			for (const anc of resolveFolderChain(org, meta.folderId).chain) {
				if (activeFoldersByPath.has(anc.folderPath)) syncedFoldersInVault.add(anc.folderPath);
			}
		}
	}

	// Pre-resolve folder _索引.md paths so atomic notes & cross-folder links use exact real paths
	const folderIndexResolutions = new Map<string, SyncNoteTargetResolution>();
	const folderIndexPathByFolder = new Map<string, string>();
	for (const fp of syncedFoldersInVault) {
		const meta = activeFoldersByPath.get(fp)!;
		const shouldRefresh = scope === "all" || affectedFolderPaths.has(fp);
		if (shouldRefresh) {
			const segs = fp.split("/");
			usedPaths.delete(`${fp}/_索引.md`);
			const res = resolveNoteTarget({
				lhId: meta.indexLhId,
				folderId: meta.folderId,
				desiredMirrorRelPath: `${fp}/_索引.md`,
				preferredBaseSegments: segs,
				preferredFileBase: "_索引",
				uniqueHint: meta.folderId ?? "uncat",
				manifest,
				vaultIndex,
				usedPaths,
				vfs,
			});
			folderIndexResolutions.set(fp, res);
			folderIndexPathByFolder.set(fp, stripMdExt(res.targetRelPath));
			resolvedPathByLhId.set(meta.indexLhId, res.targetRelPath);
		} else {
			const diskRel = vaultIndex.diskByLhId.get(meta.indexLhId);
			if (diskRel) {
				folderIndexPathByFolder.set(fp, stripMdExt(diskRel));
			}
		}
	}

	// ── Phase 2: Render & Sync In-Scope Atomic Notes ────────────────────────
	const allDeepenings = stores.obsidianDeepeningStore.readAllDeepenings();
	const diskContentCache = new Map<string, string>();
	const vaultFileContainsAnchor = (relPathWithExt: string, blockAnchor: string): boolean => {
		const lhIdForRel = vaultIndex.diskLhIdByPath.get(relPathWithExt);
		if (lhIdForRel && renderedMarkdownByLhId.has(lhIdForRel)) {
			return renderedMarkdownByLhId.get(lhIdForRel)!.includes(`^${blockAnchor}`);
		}
		let content = diskContentCache.get(relPathWithExt);
		if (content === undefined) {
			try {
				content = vfs.exists(relPathWithExt) ? vfs.readUtf8(relPathWithExt) : "";
			} catch {
				content = "";
			}
			diskContentCache.set(relPathWithExt, content);
		}
		return content.includes(`^${blockAnchor}`);
	};

	const atomicNoteHasWeak = new Map<string, boolean>();
	for (const node of graph.nodes) {
		const cachedWeak = manifest.entries[`node:${node.id}`]?.hasWeakPoint;
		if (cachedWeak) atomicNoteHasWeak.set(node.id, true);
	}
	for (const node of inScopeNodes) {
		const res = atomicNoteResolutions.get(node.id)!;
		const foldersSet = new Set<string>();
		const provenanceSources: AtomicNoteProvenanceSource[] = [];
		const seenProv = new Set<string>();
		let latestUpdatedAt = node.createdAt;

		for (const pt of node.provenance) {
			const src = sourcesById.get(pt.chatId);
			if (src) {
				const fInfo = sourceFolderLabel(org, src.id);
				foldersSet.add(fInfo.folderPath);
				if (src.importedAt > latestUpdatedAt) latestUpdatedAt = src.importedAt;
				const key = `notes:${src.id}`;
				if (!seenProv.has(key)) {
					seenProv.add(key);
					const fileName = src.filePath.split(/[\\/]/).pop() || src.filePath;
					const displayLabel = org.placements[src.id]?.name || fileName;
					provenanceSources.push({
						kind: "notes",
						sourceId: src.id,
						label: displayLabel,
						fileName,
					});
				}
				continue;
			}

			const summary = summaryById.get(pt.chatId);
			if (summary) {
				const fInfo = sourceFolderLabel(org, summary.id);
				foldersSet.add(fInfo.folderPath);
				if (summary.updatedAt > latestUpdatedAt) latestUpdatedAt = summary.updatedAt;
				const chatTitle = org.placements[summary.id]?.name || summary.title || summary.id;
				const targetChat = targetChats.get(summary.id);
				const isSectionedPaper = Boolean(
					targetChat?.kind === "paper" && targetChat.paper && isPaperSectionThreadsEnabled(targetChat.paper),
				);

				let targetLhId = `chat:${summary.id}`;
				let provKind: AtomicNoteProvenanceSource["kind"] =
					summary.kind === "paper" ? "paper-legacy" : "teach";
				let provLabel = chatTitle;
				let resolvedSecId = pt.sectionId;

				if (targetChat && isSectionedPaper) {
					if (!resolvedSecId && pt.messageId) {
						resolvedSecId = findMessageSectionInPaper(targetChat, pt.messageId);
					}
					if (resolvedSecId === "overview") {
						provKind = "paper-overview";
						provLabel = `${chatTitle} · 全篇鸟瞰`;
					} else if (resolvedSecId === "synthesis") {
						provKind = "paper-synthesis";
						provLabel = `${chatTitle} · 收尾复盘`;
					} else if (resolvedSecId) {
						const secLhId = `chat:${summary.id}:sec:${resolvedSecId}`;
						if (resolvedPathByLhId.has(secLhId)) {
							targetLhId = secLhId;
							provKind = "paper-section";
							provLabel = `${chatTitle} · ${sectionTitleOfPaper(targetChat, resolvedSecId)}`;
						} else {
							provKind = "paper-overview";
						}
					} else {
						provKind = "paper-overview";
					}
				} else if (!targetChat && summary.kind === "paper" && resolvedSecId && resolvedSecId !== "overview" && resolvedSecId !== "synthesis") {
					const secLhId = `chat:${summary.id}:sec:${resolvedSecId}`;
					if (resolvedPathByLhId.has(secLhId)) {
						targetLhId = secLhId;
						provKind = "paper-section";
						const cachedTitle = manifest.entries[secLhId]?.title;
						provLabel = cachedTitle || `${chatTitle} · ${resolvedSecId}`;
					} else if (resolvedPathByLhId.has(`chat:${summary.id}`)) {
						provKind = "paper-overview";
					}
				}

				const dedupeKey = `${targetLhId}:${pt.messageId}`;
				if (seenProv.has(dedupeKey)) continue;
				seenProv.add(dedupeKey);

				const targetRel = resolvedPathByLhId.get(targetLhId);
				let blockAnchor: string | undefined;
				if (targetRel && pt.messageId) {
					const candidateAnchor = `msg-${sanitizeObsidianBlockId(pt.messageId)}`;
					if (vaultFileContainsAnchor(targetRel, candidateAnchor)) {
						blockAnchor = candidateAnchor;
					}
				}
				const excerpt = targetChat ? firstTeacherExcerpt(targetChat, pt.messageId, resolvedSecId) : undefined;

				provenanceSources.push({
					kind: provKind,
					sourceId: summary.id,
					label: provLabel,
					...(targetRel ? { notePath: stripMdExt(targetRel) } : {}),
					...(blockAnchor ? { blockAnchor } : {}),
					...(excerpt ? { excerpt } : {}),
				});
				continue;
			}

			// Deleted / archived chat preserved in graph
			const archivedRel = vaultIndex.diskByLhId.get(`chat:${pt.chatId}`);
			const key = `archived:${pt.chatId}:${pt.messageId}`;
			if (!seenProv.has(key)) {
				seenProv.add(key);
				const archivedTitle = manifest.entries[`chat:${pt.chatId}`]?.title || "历史学习记录";
				provenanceSources.push({
					kind: "archived",
					sourceId: pt.chatId,
					label: archivedTitle,
					...(archivedRel ? { notePath: stripMdExt(archivedRel) } : {}),
				});
			}
		}

		if (foldersSet.size === 0) {
			foldersSet.add(OBSIDIAN_UNCATEGORIZED_FOLDER);
		}
		const folders = Array.from(foldersSet);
		const nodeFids = nodeFolderIds(node);

		// Collect practice examples (from target practice chats + cached manifest of already-synced practice chats)
		const practiceExamples: AtomicNotePracticeExample[] = [];
		const seenPracticeKeys = new Set<string>();
		for (const pInfo of targetPracticeFullInsights.values()) {
			const chatTitle = org.placements[pInfo.chat.id]?.name || pInfo.chat.title || pInfo.chat.id;
			for (const prob of pInfo.insights.problems) {
				const match = matchPracticeProblemToNode({
					nodeId: node.id,
					problem: prob,
					contextNodeIds: pInfo.insights.contextNodeIds,
					practiceFolderId: pInfo.folderId,
					nodeFolderIds: nodeFids,
				});
				if (!match.matched) continue;
				const key = `${pInfo.chat.id}:${prob.problemCallId}`;
				if (seenPracticeKeys.has(key)) continue;
				seenPracticeKeys.add(key);
				practiceExamples.push({
					chatId: pInfo.chat.id,
					chatTitle,
					notePath: pInfo.notePath,
					problemAnchor: prob.problemAnchor,
					weakAnchor: prob.weakAnchor,
					statement: prob.statement,
					mode: prob.mode,
					outcome: prob.outcome,
					verdict: prob.verdict,
					isDirectTarget: match.isDirectTarget,
				});
			}
			if (pInfo.insights.problems.length === 0 && pInfo.insights.contextNodeIds.includes(node.id)) {
				const key = `${pInfo.chat.id}:ctx`;
				if (!seenPracticeKeys.has(key)) {
					seenPracticeKeys.add(key);
					practiceExamples.push({
						chatId: pInfo.chat.id,
						chatTitle,
						notePath: pInfo.notePath,
						statement: "练习会话选定了本命题作为练习上下文。",
						isDirectTarget: true,
					});
				}
			}
		}

		// Also include already-synced non-target practice chats from manifest (without reading chatStore!)
		for (const entry of Object.values(manifest.entries)) {
			if (entry.lhType !== "practice" || !entry.practiceLinks?.length) continue;
			const chatId = extractChatIdFromLhId(entry.lhId);
			if (!chatId || targetChats.has(chatId)) continue;
			const diskRel = vaultIndex.diskByLhId.get(entry.lhId);
			if (!diskRel) continue;
			for (const link of entry.practiceLinks) {
				if (link.nodeId !== node.id) continue;
				const key = `${chatId}:${link.problemCallId}`;
				if (seenPracticeKeys.has(key)) continue;
				seenPracticeKeys.add(key);
				practiceExamples.push({
					chatId,
					chatTitle: entry.title || chatId,
					notePath: stripMdExt(diskRel),
					problemAnchor: link.problemAnchor,
					weakAnchor: link.weakAnchor,
					statement: link.statement,
					mode: link.mode,
					outcome: link.outcome,
					verdict: link.verdict,
					isDirectTarget: link.isDirectTarget,
				});
			}
		}

		// Collect direct teaching/paper weak points matching provenance messages/sections
		const atomicWeakPoints: AtomicNoteWeakPoint[] = [];
		const seenWeakKeys = new Set<string>();
		for (const w of targetWeakPoints) {
			if (w.kindLabel === "练习") continue; // practice weak points already ride in practiceExamples
			const matchesNode = node.provenance.some(
				(pt) =>
					pt.chatId === w.chatId &&
					((w.sourceMessageId && pt.messageId === w.sourceMessageId) ||
						(w.sectionId && pt.sectionId === w.sectionId)),
			);
			if (!matchesNode) continue;
			const key = `${w.targetNotePath}#${w.anchorId}`;
			if (seenWeakKeys.has(key)) continue;
			seenWeakKeys.add(key);
			atomicWeakPoints.push({
				sourceTitle: w.sessionTitle,
				notePath: w.targetNotePath,
				anchorId: w.anchorId,
				reason: w.reason,
				label: w.label,
			});
		}

		const persistedDeepening = allDeepenings[node.id] ?? null;
		if (persistedDeepening && persistedDeepening.deepenedAt > latestUpdatedAt) {
			latestUpdatedAt = persistedDeepening.deepenedAt;
		}

		const renderedAtomic = renderObsidianAtomicNote({
			node,
			nodesById,
			chains: graph.chains,
			atomicNotePathById,
			folders,
			folderIndexPathByFolder,
			provenanceSources,
			practiceExamples,
			weakPoints: atomicWeakPoints,
			deepening: persistedDeepening,
			deepenStatus: persistedDeepening ? "deepened" : "basic",
		});

		atomicNoteHasWeak.set(node.id, renderedAtomic.tags.includes("lh/薄弱点"));

		const atomicChanged = syncManagedNoteFile({
			lhId: renderedAtomic.lhId,
			lhType: "atomic",
			title: renderedAtomic.title,
			folderId: null,
			folderLabel: folders[0] ?? OBSIDIAN_UNCATEGORIZED_FOLDER,
			updatedAt: latestUpdatedAt,
			resolution: res,
			managedBody: renderedAtomic.managedBody,
			tags: renderedAtomic.tags,
			aliases: renderedAtomic.aliases,
			folders: renderedAtomic.folders,
			sources: renderedAtomic.sources,
			deepenStatus: renderedAtomic.deepenStatus,
			manifestMeta: {
				lhType: "atomic",
				title: renderedAtomic.title,
				hasWeakPoint: renderedAtomic.tags.includes("lh/薄弱点"),
			},
			forceSet,
			manifest,
			vaultIndex,
			vfs,
			vacatedDirs,
			created,
			updated,
			skipped,
			conflicts,
		});
		if (atomicChanged) {
			manifestChanged = true;
		}
	}

	// ── Phase 2b: Sync Tier-3 Local Session/Paper `.canvas` Boards ────────
	const graphPositions: Readonly<Record<string, Position>> = stores.graphStore.readPositions();
	const atomicNodesPresentOnDisk = graph.nodes.filter((n) => atomicNotePathById.has(n.id));
	const canvasPropInputForNode = (
		node: GraphNode,
		group?: { groupKey: string; groupLabel: string },
	): CanvasPropositionInput | null => {
		const notePath = atomicNotePathById.get(node.id);
		if (!notePath) return null;
		return {
			node,
			vaultFilePath: toVaultFilePath(`${notePath}.md`),
			...(group ? { groupKey: group.groupKey, groupLabel: group.groupLabel } : {}),
			hasWeakPoint: atomicNoteHasWeak.get(node.id) ?? false,
		};
	};

	for (const planned of plannedChats) {
		const chatCanvasLhId = `canvas:chat:${planned.chat.id}`;
		if (!planned.canvasRelPath) {
			if (removeManagedCanvasFile({ lhId: chatCanvasLhId, manifest, vfs, vacatedDirs })) {
				manifestChanged = true;
			}
			continue;
		}
		const associatedNodes = graph.nodes.filter(
			(n) => atomicNotePathById.has(n.id) && n.provenance.some((pt) => pt.chatId === planned.chat.id),
		);
		const propInputs = associatedNodes
			.map((n) => canvasPropInputForNode(n))
			.filter((x): x is CanvasPropositionInput => x !== null);

		let doc: JsonCanvasDocument;
		if (planned.kind === "sectioned-paper") {
			const chat = planned.chat;
			const stages: CanvasPaperSectionStage[] = planned.plan.directoryEntries
				.filter((e) => e.kind !== "archived" || (chat.paper?.sections?.[e.id]?.messages.length ?? 0) > 0)
				.map((e) => ({
					id: e.id,
					title: e.title,
					depth: e.depth,
					kind: e.kind,
					status: e.status,
					pageStart: e.pageStart,
					pageEnd: e.pageEnd,
					source: e.source,
					hasMessages: (chat.paper?.sections?.[e.id]?.messages.length ?? 0) > 0,
				}));
			const sectionIdByPropId = new Map<string, string>();
			for (const node of associatedNodes) {
				for (const pt of node.provenance) {
					if (pt.chatId !== chat.id) continue;
					const secId = pt.sectionId || (pt.messageId ? findMessageSectionInPaper(chat, pt.messageId) : undefined);
					if (secId) {
						sectionIdByPropId.set(node.id, secId);
						break;
					}
				}
				if (!sectionIdByPropId.has(node.id)) {
					sectionIdByPropId.set(node.id, "overview");
				}
			}
			doc = renderObsidianPaperCanvas({
				chatId: chat.id,
				paperTitle: planned.title,
				stages,
				sectionIdByPropId,
				propositions: propInputs,
				chains: graph.chains,
				positions: graphPositions,
			});
		} else if (planned.chat.kind === "paper") {
			doc = renderObsidianPaperCanvas({
				chatId: planned.chat.id,
				paperTitle: planned.title,
				stages: [],
				sectionIdByPropId: new Map(),
				propositions: propInputs,
				chains: graph.chains,
				positions: graphPositions,
			});
		} else {
			const planStatuses = planned.chat.tree
				? derivePlanStatusesLh(planned.chat.tree, planned.chat.messages)
				: undefined;
			const planNodeByPropId = deriveTeachPlanPropLinks(planned.chat, associatedNodes);
			doc = renderObsidianTeachCanvas({
				chatId: planned.chat.id,
				title: planned.title,
				tree: planned.chat.tree,
				planStatuses,
				planNodeByPropId,
				propositions: propInputs,
				chains: graph.chains,
				positions: graphPositions,
			});
		}

		if (
			syncManagedCanvasFile({
				lhId: chatCanvasLhId,
				title: `${planned.title} · 图谱白板`,
				folderId: planned.folderId,
				desiredRelPath: planned.canvasRelPath,
				lhMirrorPath: planned.canvasRelPath,
				document: doc,
				manifest,
				vfs,
				vacatedDirs,
				created,
				updated,
				skipped,
			})
		) {
			manifestChanged = true;
		}
	}

	// Clean up truly empty vacated directories before refreshing indexes
	for (const vacated of vacatedDirs) {
		vfs.cleanupEmptyDirs(vacated);
	}

	// ── Phase 3: Refresh Affected `_索引.md` & Root `00-总览索引.md` ───────────
	// Gather materialized sessions, weak points, and atomic notes across Vault (combining live targetChats + manifest for untouched synced chats)
	interface MaterializedSessionInfo {
		chatId: string;
		title: string;
		kind: ChatKind;
		kindLabel: string;
		folderId: string | null;
		folderPath: string;
		notePath: string;
		updatedAt: string;
		sectionCount?: number;
		weakCount: number;
		atomicNodeIds: string[];
	}
	const materializedSessions: MaterializedSessionInfo[] = [];
	const weakPointsByChatId = new Map<string, SyncedWeakPointInfo[]>();
	for (const w of targetWeakPoints) {
		const list = weakPointsByChatId.get(w.chatId) ?? [];
		list.push(w);
		weakPointsByChatId.set(w.chatId, list);
	}

	for (const s of allSummaries) {
		const lhId = `chat:${s.id}`;
		const relPath = resolvedPathByLhId.get(lhId);
		if (!relPath) continue;
		const notePath = stripMdExt(relPath);
		const folderInfo = sourceFolderLabel(org, s.id);
		const title = org.placements[s.id]?.name || s.title || s.id;
		const kind = (s.kind ?? "teach") as ChatKind;

		if (targetChats.has(s.id)) {
			const chat = targetChats.get(s.id)!;
			const wList = weakPointsByChatId.get(s.id) ?? [];
			const entry = manifest.entries[lhId];
			materializedSessions.push({
				chatId: s.id,
				title,
				kind,
				kindLabel: chatKindLabelZh(kind),
				folderId: folderInfo.folderId,
				folderPath: folderInfo.folderPath,
				notePath,
				updatedAt: chat.updatedAt,
				sectionCount: entry?.sectionCount,
				weakCount: wList.length,
				atomicNodeIds: entry?.atomicNodeIds ?? [],
			});
		} else {
			// Untouched already-synced chat: read strictly from manifest (zero chatStore.getChat calls!)
			const overviewEntry = manifest.entries[lhId];
			const secEntries = Object.values(manifest.entries).filter(
				(e) => e.lhId.startsWith(`chat:${s.id}:sec:`) && vaultIndex.diskByLhId.has(e.lhId),
			);
			const allChatWeak: SyncedWeakPointInfo[] = [];
			if (overviewEntry?.weakPoints?.length) {
				for (const w of overviewEntry.weakPoints) {
					allChatWeak.push({
						lhId,
						chatId: s.id,
						sessionTitle: title,
						sessionNotePath: notePath,
						kindLabel: chatKindLabelZh(kind),
						folderId: folderInfo.folderId,
						folderPath: folderInfo.folderPath,
						targetNotePath: notePath,
						anchorId: w.anchorId,
						reason: w.reason,
						label: w.label,
						atomicNodeIds: overviewEntry.atomicNodeIds ?? [],
					});
				}
			}
			for (const secE of secEntries) {
				const secRel = vaultIndex.diskByLhId.get(secE.lhId);
				if (!secRel || !secE.weakPoints?.length) continue;
				const secPathNoExt = stripMdExt(secRel);
				for (const w of secE.weakPoints) {
					allChatWeak.push({
						lhId: secE.lhId,
						chatId: s.id,
						sessionTitle: title,
						sessionNotePath: notePath,
						kindLabel: chatKindLabelZh(kind),
						folderId: folderInfo.folderId,
						folderPath: folderInfo.folderPath,
						targetNotePath: secPathNoExt,
						anchorId: w.anchorId,
						reason: w.reason,
						label: w.label,
						atomicNodeIds: secE.atomicNodeIds ?? overviewEntry?.atomicNodeIds ?? [],
					});
				}
			}
			weakPointsByChatId.set(s.id, allChatWeak);
			materializedSessions.push({
				chatId: s.id,
				title,
				kind,
				kindLabel: chatKindLabelZh(kind),
				folderId: folderInfo.folderId,
				folderPath: folderInfo.folderPath,
				notePath,
				updatedAt: s.updatedAt,
				sectionCount: overviewEntry?.sectionCount ?? (secEntries.length > 0 ? secEntries.length : undefined),
				weakCount: allChatWeak.length,
				atomicNodeIds: overviewEntry?.atomicNodeIds ?? [],
			});
		}
	}

	const allMaterializedWeakPoints: SyncedWeakPointInfo[] = [];
	for (const s of materializedSessions) {
		allMaterializedWeakPoints.push(...(weakPointsByChatId.get(s.chatId) ?? []));
	}

	// Precompute atomic notes associated with each folder path (subtree)
	const atomicFolderPathsOf = (node: GraphNode): string[] => {
		const paths = new Set<string>();
		for (const pt of node.provenance) {
			const fInfo = sourceFolderLabel(org, pt.chatId);
			paths.add(fInfo.folderPath);
		}
		if (paths.size === 0) paths.add(OBSIDIAN_UNCATEGORIZED_FOLDER);
		return Array.from(paths);
	};

	const isWithinFolderPath = (candidatePath: string, folderPath: string): boolean =>
		candidatePath === folderPath || candidatePath.startsWith(`${folderPath}/`);

	const sortedSyncedFolders = Array.from(syncedFoldersInVault).sort((a, b) => a.localeCompare(b));
	const inScopeNodeIdSet = new Set(inScopeNodes.map((n) => n.id));
	const folderCanvasLhIdOf = (folderId: string | null): string =>
		folderId ? `canvas:folder:${folderId}` : "canvas:uncategorized";

	// Clean up stale folder `_知识图谱.canvas` for folders that became empty or lost all knowledge nodes
	if (manifest.canvases) {
		const activeFolderCanvasLhIds = new Set<string>();
		for (const fp of sortedSyncedFolders) {
			const meta = activeFoldersByPath.get(fp)!;
			const hasSubtreeAtomic = atomicNodesPresentOnDisk.some((n) =>
				atomicFolderPathsOf(n).some((afp) => isWithinFolderPath(afp, fp)),
			);
			if (hasSubtreeAtomic) activeFolderCanvasLhIds.add(folderCanvasLhIdOf(meta.folderId));
		}
		for (const entry of Object.values(manifest.canvases)) {
			if (!entry.lhId.startsWith("canvas:folder:") && entry.lhId !== "canvas:uncategorized") continue;
			if (activeFolderCanvasLhIds.has(entry.lhId)) continue;
			const entryFp = path.posix.dirname(entry.relativePath);
			if (scope !== "all" && !affectedOldFolderIds.has(entry.folderId) && !affectedFolderPaths.has(entryFp)) continue;
			if (removeManagedCanvasFile({ lhId: entry.lhId, manifest, vfs, vacatedDirs })) {
				manifestChanged = true;
			}
		}
	}

	// Sync Tier-2 folder `_知识图谱.canvas` for all folders in subtree containing knowledge nodes
	const folderCanvasRelPathByFolder = new Map<string, string>();
	const labelForSourceId = (sourceId: string): string => {
		const sum = summaryById.get(sourceId);
		if (sum) return org.placements[sum.id]?.name || sum.title || sum.id;
		const src = sourcesById.get(sourceId);
		if (src) {
			const fname = src.filePath.split(/[\\/]/).pop() || src.filePath;
			return org.placements[src.id]?.name || fname;
		}
		return manifest.entries[`chat:${sourceId}`]?.title || "历史会话";
	};

	for (const fp of sortedSyncedFolders) {
		const meta = activeFoldersByPath.get(fp)!;
		const subtreeNodes = atomicNodesPresentOnDisk
			.filter((n) => atomicFolderPathsOf(n).some((afp) => isWithinFolderPath(afp, fp)))
			.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
		if (subtreeNodes.length === 0) continue;

		const canvasLhId = folderCanvasLhIdOf(meta.folderId);
		const desiredCanvasRel = `${fp}/_知识图谱.canvas`;
		folderCanvasRelPathByFolder.set(fp, desiredCanvasRel);

		const existingCanvasEntry = manifest.canvases?.[canvasLhId];
		const touchesInScope = subtreeNodes.some((n) => inScopeNodeIdSet.has(n.id));
		const shouldSyncFolderCanvas =
			scope === "all" ||
			affectedFolderPaths.has(fp) ||
			(Boolean(existingCanvasEntry) && (existingCanvasEntry!.relativePath !== desiredCanvasRel || touchesInScope));
		if (!shouldSyncFolderCanvas) continue;

		// Determine child-subfolder vs session grouping inside this folder's canvas
		const childSubfolderSet = new Set<string>();
		for (const n of subtreeNodes) {
			for (const pt of n.provenance) {
				const pf = sourceFolderLabel(org, pt.chatId).folderPath;
				if (pf !== fp && isWithinFolderPath(pf, fp)) {
					const relChild = pf.slice(fp.length + 1).split("/")[0]!;
					childSubfolderSet.add(`${fp}/${relChild}`);
				}
			}
		}

		const canvasProps: CanvasPropositionInput[] = [];
		for (const n of subtreeNodes) {
			let groupKey: string;
			let groupLabel: string;
			if (childSubfolderSet.size > 0) {
				const matchingSub = n.provenance
					.map((pt) => sourceFolderLabel(org, pt.chatId).folderPath)
					.find((pf) => pf !== fp && isWithinFolderPath(pf, fp));
				if (matchingSub) {
					const relChild = matchingSub.slice(fp.length + 1).split("/")[0]!;
					const directChildPath = `${fp}/${relChild}`;
					groupKey = `sub:${directChildPath}`;
					groupLabel = activeFoldersByPath.get(directChildPath)?.folderName || relChild;
				} else {
					groupKey = `direct:${fp}`;
					groupLabel = meta.folderName;
				}
			} else {
				const inFolderPt = n.provenance.find((pt) => isWithinFolderPath(sourceFolderLabel(org, pt.chatId).folderPath, fp));
				const sid = inFolderPt?.chatId ?? birthSessionOf(n) ?? "unknown";
				groupKey = `session:${sid}`;
				groupLabel = labelForSourceId(sid);
			}
			const item = canvasPropInputForNode(n, { groupKey, groupLabel });
			if (item) canvasProps.push(item);
		}

		const folderCanvasDoc = renderObsidianTopicGraphCanvas({
			propositions: canvasProps,
			chains: graph.chains,
			positions: graphPositions,
		});
		if (
			syncManagedCanvasFile({
				lhId: canvasLhId,
				title: `${meta.folderName} · 知识图谱白板`,
				folderId: meta.folderId,
				desiredRelPath: desiredCanvasRel,
				lhMirrorPath: desiredCanvasRel,
				document: folderCanvasDoc,
				manifest,
				vfs,
				vacatedDirs,
				created,
				updated,
				skipped,
			})
		) {
			manifestChanged = true;
		}
	}

	// Sync each affected folder's `_索引.md` (sorted deepest-first or parent-first deterministically)
	for (const fp of sortedSyncedFolders) {
		const res = folderIndexResolutions.get(fp);
		if (!res) continue; // not in affected refresh scope
		const meta = activeFoldersByPath.get(fp)!;

		const parentFolder =
			meta.parentFolderPath && folderIndexPathByFolder.has(meta.parentFolderPath)
				? {
						name: activeFoldersByPath.get(meta.parentFolderPath)!.folderName,
						indexPath: folderIndexPathByFolder.get(meta.parentFolderPath)!,
					}
				: null;

		const directSubfolders: FolderIndexSubfolderEntry[] = [];
		for (const childFp of sortedSyncedFolders) {
			const childMeta = activeFoldersByPath.get(childFp)!;
			if (childMeta.parentFolderPath !== fp) continue;
			const childSessionsCount = materializedSessions.filter((s) => isWithinFolderPath(s.folderPath, childFp)).length;
			const childAtomicCount = atomicNodesPresentOnDisk.filter((n) =>
				atomicFolderPathsOf(n).some((afp) => isWithinFolderPath(afp, childFp)),
			).length;
			directSubfolders.push({
				name: childMeta.folderName,
				indexPath: folderIndexPathByFolder.get(childFp),
				sessionCount: childSessionsCount,
				atomicCount: childAtomicCount,
			});
		}

		const directSessions: FolderIndexSessionEntry[] = materializedSessions
			.filter((s) => s.folderPath === fp)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title))
			.map((s) => ({
				title: s.title,
				notePath: s.notePath,
				kindLabel: s.kindLabel,
				sectionCount: s.sectionCount,
				weakCount: s.weakCount,
			}));

		const directNotesSources = (directSourcesByFolderPath.get(fp) ?? []).map((src) => ({
			fileName: src.filePath.split(/[\\/]/).pop() || src.filePath,
		}));

		const subtreeAtomic: FolderIndexAtomicEntry[] = atomicNodesPresentOnDisk
			.filter((n) => atomicFolderPathsOf(n).some((afp) => isWithinFolderPath(afp, fp)))
			.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
			.map((n) => ({
				nodeId: n.id,
				name: n.name,
				notePath: atomicNotePathById.get(n.id)!,
				statement: n.statement,
				hasWeakPoint: atomicNoteHasWeak.get(n.id) ?? false,
			}));

		const subtreeWeak: FolderIndexWeakPointEntry[] = allMaterializedWeakPoints
			.filter((w) => isWithinFolderPath(w.folderPath, fp))
			.map((w) => ({
				sessionTitle: w.sessionTitle,
				targetNotePath: w.targetNotePath,
				anchorId: w.anchorId,
				reason: w.reason,
				label: w.label,
			}));

		const renderedIdx = renderObsidianFolderIndex({
			folderId: meta.folderId,
			folderName: meta.folderName,
			folderPath: fp,
			parentFolder,
			subfolders: directSubfolders,
			sessions: directSessions,
			notesSources: directNotesSources,
			atomicNotes: subtreeAtomic,
			weakPoints: subtreeWeak,
			canvasPath: folderCanvasRelPathByFolder.get(fp) ?? null,
		});

		const idxChanged = syncManagedNoteFile({
			lhId: renderedIdx.lhId,
			lhType: "index",
			title: renderedIdx.title,
			folderId: meta.folderId,
			folderLabel: fp,
			updatedAt: syncedAt,
			resolution: res,
			managedBody: renderedIdx.managedBody,
			tags: renderedIdx.tags,
			manifestMeta: { lhType: "index", title: renderedIdx.title },
			forceSet,
			manifest,
			vaultIndex,
			vfs,
			vacatedDirs,
			created,
			updated,
			skipped,
			conflicts,
		});
		if (idxChanged) manifestChanged = true;
	}

	// Clean up any vacated directories from index and canvas migrations
	for (const vacated of vacatedDirs) {
		vfs.cleanupEmptyDirs(vacated);
	}

	// ── Tier-1 Root `00-全库知识图谱.canvas` ──────────────────────────────────
	const distinctRootFolders = new Set<string>();
	for (const n of atomicNodesPresentOnDisk) {
		const birthId = birthSessionOf(n);
		const fp = birthId ? sourceFolderLabel(org, birthId).folderPath : OBSIDIAN_UNCATEGORIZED_FOLDER;
		distinctRootFolders.add(fp);
	}
	const groupRootByFolder = distinctRootFolders.size >= 2;
	const rootCanvasProps: CanvasPropositionInput[] = [];
	for (const n of atomicNodesPresentOnDisk) {
		const birthId = birthSessionOf(n);
		const fp = birthId ? sourceFolderLabel(org, birthId).folderPath : OBSIDIAN_UNCATEGORIZED_FOLDER;
		const group = groupRootByFolder
			? { groupKey: `folder:${fp}`, groupLabel: fp }
			: birthId
				? { groupKey: `session:${birthId}`, groupLabel: labelForSourceId(birthId) }
				: { groupKey: `folder:${fp}`, groupLabel: fp };
		const item = canvasPropInputForNode(n, group);
		if (item) rootCanvasProps.push(item);
	}
	const rootCanvasDoc = renderObsidianTopicGraphCanvas({
		propositions: rootCanvasProps,
		chains: graph.chains,
		positions: graphPositions,
	});
	if (
		syncManagedCanvasFile({
			lhId: "canvas:root",
			title: "全库知识图谱白板",
			folderId: null,
			desiredRelPath: "00-全库知识图谱.canvas",
			lhMirrorPath: "00-全库知识图谱.canvas",
			document: rootCanvasDoc,
			manifest,
			vfs,
			vacatedDirs,
			created,
			updated,
			skipped,
		})
	) {
		manifestChanged = true;
	}

	// ── Root `00-总览索引.md` ─────────────────────────────────────────────
	usedPaths.delete("00-总览索引.md");
	const rootIndexRes = resolveNoteTarget({
		lhId: "index:root",
		folderId: null,
		desiredMirrorRelPath: "00-总览索引.md",
		preferredBaseSegments: [],
		preferredFileBase: "00-总览索引",
		uniqueHint: "root",
		manifest,
		vaultIndex,
		usedPaths,
		vfs,
	});

	const topFolders: RootIndexFolderEntry[] = sortedSyncedFolders
		.filter((fp) => activeFoldersByPath.get(fp)?.parentFolderPath === null)
		.map((fp) => {
			const meta = activeFoldersByPath.get(fp)!;
			return {
				folderPath: fp,
				name: meta.folderName,
				indexPath: folderIndexPathByFolder.get(fp),
				sessionCount: materializedSessions.filter((s) => isWithinFolderPath(s.folderPath, fp)).length,
				atomicCount: atomicNodesPresentOnDisk.filter((n) =>
					atomicFolderPathsOf(n).some((afp) => isWithinFolderPath(afp, fp)),
				).length,
				weakCount: allMaterializedWeakPoints.filter((w) => isWithinFolderPath(w.folderPath, fp)).length,
			};
		});

	const degreeById = new Map<string, number>();
	for (const c of graph.chains) {
		degreeById.set(c.conclusion, (degreeById.get(c.conclusion) ?? 0) + 1);
		for (const p of c.premises) degreeById.set(p, (degreeById.get(p) ?? 0) + 1);
	}

	const coreAtomicNotes: RootIndexAtomicEntry[] = [...atomicNodesPresentOnDisk]
		.sort((a, b) => {
			const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
			if (degDiff !== 0) return degDiff;
			const provDiff = b.provenance.length - a.provenance.length;
			if (provDiff !== 0) return provDiff;
			return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
		})
		.slice(0, 20)
		.map((n) => ({
			nodeId: n.id,
			name: n.name,
			notePath: atomicNotePathById.get(n.id)!,
			statement: n.statement,
			folders: atomicFolderPathsOf(n),
			degree: degreeById.get(n.id) ?? 0,
			hasWeakPoint: atomicNoteHasWeak.get(n.id) ?? false,
		}));

	const rootWeakEntries: RootIndexWeakPointEntry[] = allMaterializedWeakPoints.map((w) => ({
		folderPath: w.folderPath,
		folderIndexPath: folderIndexPathByFolder.get(w.folderPath),
		sessionTitle: w.sessionTitle,
		sessionNotePath: w.sessionNotePath,
		kindLabel: w.kindLabel,
		anchorId: w.anchorId,
		targetNotePath: w.targetNotePath,
		reason: w.reason,
		label: w.label,
		atomicLinks: w.atomicNodeIds
			.map((nid) => {
				const np = atomicNotePathById.get(nid);
				const node = nodesById.get(nid);
				return np && node ? { name: node.name, notePath: np } : null;
			})
			.filter((x): x is { name: string; notePath: string } => x !== null),
	}));

	const recentSessions: RootIndexSessionEntry[] = [...materializedSessions]
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.chatId.localeCompare(b.chatId))
		.slice(0, 10)
		.map((s) => ({
			title: s.title,
			notePath: s.notePath,
			kindLabel: s.kindLabel,
			folderPath: s.folderPath,
		}));

	const teachCount = materializedSessions.filter((s) => s.kind === "teach").length;
	const practiceCount = materializedSessions.filter((s) => s.kind === "practice").length;
	const paperCount = materializedSessions.filter((s) => s.kind === "paper").length;

	const renderedRoot = renderObsidianRootIndex({
		stats: {
			totalSessions: materializedSessions.length,
			teachCount,
			practiceCount,
			paperCount,
			atomicNoteCount: atomicNodesPresentOnDisk.length,
			deepenedAtomicCount: atomicNodesPresentOnDisk.filter((n) => Boolean(allDeepenings[n.id])).length,
			notesSourceCount: allSources.filter((s) => sourceIdsInGraph.has(s.id)).length,
			weakPointCount: allMaterializedWeakPoints.length,
		},
		topFolders,
		weakPoints: rootWeakEntries,
		coreAtomicNotes,
		recentSessions,
		canvasPath: "00-全库知识图谱.canvas",
	});

	if (
		syncManagedNoteFile({
			lhId: renderedRoot.lhId,
			lhType: "index",
			title: renderedRoot.title,
			folderId: null,
			folderLabel: "",
			updatedAt: syncedAt,
			resolution: rootIndexRes,
			managedBody: renderedRoot.managedBody,
			tags: renderedRoot.tags,
			manifestMeta: { lhType: "index", title: renderedRoot.title },
			forceSet,
			manifest,
			vaultIndex,
			vfs,
			vacatedDirs,
			created,
			updated,
			skipped,
			conflicts,
		})
	) {
		manifestChanged = true;
	}

	if (isMemory) {
		const exportLabel =
			scope === "folder"
				? org.folders.find((f) => f.id === options.targetId)?.name || "folder"
				: scope === "chat"
					? (options.targetId ? (org.placements[options.targetId]?.name || targetChats.get(options.targetId)?.title || targetSummaries[0]?.title) : undefined) || "session"
					: "Obsidian知识库";
		return {
			ok: true,
			memoryFiles: vfs.files!,
			exportLabel,
		};
	}

	// ── Phase 4: Non-destructive archival for deleted chats & deleted propositions ──
	if (scope === "all") {
		const activeChatIds = new Set(allSummaries.map((s) => s.id));
		const activeNodeIds = new Set(graph.nodes.map((n) => n.id));
		for (const entry of Object.values(manifest.entries)) {
			const baseChatId = extractChatIdFromLhId(entry.lhId);
			const isDeletedChat = Boolean(baseChatId && !activeChatIds.has(baseChatId));
			const isDeletedNode =
				entry.lhId.startsWith("node:") && !activeNodeIds.has(entry.lhId.slice("node:".length));
			if (!isDeletedChat && !isDeletedNode) continue;

			const relPath = vaultIndex.diskByLhId.get(entry.lhId) ?? entry.relativePath;
			const absPath = fromPosixRel(validated.targetDir, relPath);
			if (!fs.existsSync(absPath)) continue;

			const raw = fs.readFileSync(absPath, "utf-8");
			const parsed = parseObsidianMarkdown(raw);
			const title =
				typeof parsed.frontmatter.lh_title === "string" && parsed.frontmatter.lh_title.trim()
					? parsed.frontmatter.lh_title.trim()
					: path.basename(relPath, ".md");

			if (parsed.frontmatter.lh_archived !== true) {
				const archivedContent = markObsidianNoteArchived(raw, syncedAt);
				writeFileAtomicSync(absPath, archivedContent);
				entry.archivedAt = syncedAt;
				entry.relativePath = relPath;
				manifestChanged = true;
			}
			archived.push({ lhId: entry.lhId, title, relativePath: relPath });
		}
	}

	if (manifestChanged || Object.keys(manifest.entries).length === 0) {
		stores.obsidianManifestStore.write(manifest);
	}

	return {
		ok: true,
		syncReport: {
			ok: true,
			targetDir: validated.targetDir,
			vaultName: validated.vaultName,
			created,
			updated,
			skipped,
			conflicts,
			archived,
			syncedAt,
		},
	};
}

// ─── Single-flight lock & non-blocking auto-sync ────────────────────────────

const syncGlobals = globalThis as typeof globalThis & {
	__lhObsidianSyncLock?: Promise<void>;
	__lhObsidianAutoInFlight?: Set<string>;
	__lhObsidianAutoPending?: Set<string>;
};

function withObsidianSyncLock<T>(fn: () => Promise<T> | T): Promise<T> {
	const prev = syncGlobals.__lhObsidianSyncLock ?? Promise.resolve();
	const run = prev.then(fn, fn);
	syncGlobals.__lhObsidianSyncLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

/** 串行化执行同步，防止并发写盘或损坏同步清单。 */
export function runObsidianSyncExclusive(options: RunObsidianSyncOptions = {}): Promise<RunObsidianSyncResult> {
	return withObsidianSyncLock(() => runObsidianSync(options));
}

/**
 * 会话回合或知识提取沉淀后的非阻塞单会话自动增量同步：
 * - autoSync 关闭或未配置有效 Vault 路径时直接返回，绝不写盘；
 * - 单飞去重 + 尾随合并，防止同一会话并发写冲突。
 */
export function triggerAutoObsidianSync(chatId: string): Promise<void> | null {
	const { obsidian } = effectiveSettings();
	if (!obsidian.autoSync || !obsidian.vaultPath.trim()) {
		return null;
	}

	const inFlight = (syncGlobals.__lhObsidianAutoInFlight ??= new Set<string>());
	const pending = (syncGlobals.__lhObsidianAutoPending ??= new Set<string>());

	if (inFlight.has(chatId)) {
		pending.add(chatId);
		return null;
	}

	inFlight.add(chatId);
	const task = (async () => {
		try {
			do {
				pending.delete(chatId);
				await runObsidianSyncExclusive({ scope: "chat", targetId: chatId });
			} while (pending.has(chatId));
		} catch (err) {
			console.error(`[obsidian] auto-sync failed for ${chatId}:`, err);
		} finally {
			inFlight.delete(chatId);
			pending.delete(chatId);
		}
	})();

	return task;
}
