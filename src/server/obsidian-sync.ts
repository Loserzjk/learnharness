import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { resolveMineruArchiveArtifacts } from "../agent/subagents/mineru.ts";
import { readPaperFigureIndex } from "../agent/subagents/paper-figures.ts";
import { comparisonPath, isWithin, realSourcePath } from "../agent/tools/file-access.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { loadPaperDocument, relocatePaperArtifactsIfStale, type PaperDocumentIndex } from "../agent/tools/paper-document.ts";
import type { ChatKind, ChatRecord, PaperArtifacts } from "../core/contracts/chat.ts";
import { isMineruPdfPath, isValidMineruCacheKey } from "../core/mineru.ts";
import {
	planSectionedPaperExport,
	renderSectionedPaperBundle,
	type PaperFigureAssetTarget,
	type PaperParagraphInput,
} from "../core/obsidian-paper.ts";
import {
	renderObsidianLearningRecord,
	type LegacyPaperContext,
	type ObsidianAssetFile,
} from "../core/obsidian-record.ts";
import {
	composeObsidianNote,
	markObsidianNoteArchived,
	normalizeLineEndings,
	OBSIDIAN_UNCATEGORIZED_FOLDER,
	parseObsidianMarkdown,
	sanitizeObsidianSegment,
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
import { isPaperSectionThreadsEnabled } from "../core/paper-outline.ts";
import { collectPaperWorkbenchArtifacts } from "../core/paper-workbench-projection.ts";
import type { SourceFolder, SourceOrganization } from "../core/source-organization.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readObsidianManifest, writeObsidianManifest, type ObsidianSyncManifest } from "../store/obsidian-manifest.ts";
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
	targetDir: string,
): string {
	const isDirAvailable = (dirRel: string): boolean => {
		if (usedPaperDirs.has(dirRel)) return false;
		const abs = fromPosixRel(targetDir, dirRel);
		try {
			const stat = fs.statSync(abs);
			if (!stat.isDirectory()) return false;
		} catch {
			return true;
		}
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

function materializeAssets(targetDir: string, assets: readonly ObsidianAssetFile[]): void {
	if (assets.length === 0) return;
	const assetsDir = path.join(targetDir, "资源");
	fs.mkdirSync(assetsDir, { recursive: true });
	for (const asset of assets) {
		const dest = path.join(assetsDir, asset.filename);
		if (fs.existsSync(dest)) continue;
		if (asset.encoding === "base64") {
			const tmp = `${dest}.tmp-${randomUUID()}`;
			fs.writeFileSync(tmp, Buffer.from(asset.content, "base64"));
			fs.renameSync(tmp, dest);
		} else {
			writeFileAtomicSync(dest, asset.content);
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
	targetDir: string;
}): SyncNoteTargetResolution {
	const { lhId, folderId, desiredMirrorRelPath, manifest, vaultIndex, usedPaths, targetDir } = params;
	const manifestEntry = manifest.entries[lhId];
	let actualRelPath = vaultIndex.diskByLhId.get(lhId);
	if (!actualRelPath && manifestEntry) {
		const candidateAbs = fromPosixRel(targetDir, manifestEntry.relativePath);
		if (fs.existsSync(candidateAbs)) {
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

function syncManagedNoteFile(params: {
	lhId: string;
	lhType: ChatKind;
	title: string;
	folderId: string | null;
	folderLabel: string;
	updatedAt: string;
	resolution: SyncNoteTargetResolution;
	managedBody: string;
	tags: string[];
	forceSet: ReadonlySet<string>;
	manifest: ObsidianSyncManifest;
	vaultIndex: VaultMarkdownIndex;
	targetDir: string;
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
		forceSet,
		manifest,
		vaultIndex,
		targetDir,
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

	const targetAbsPath = fromPosixRel(targetDir, targetRelPath);
	const newManagedHash = sha256(managedBody);
	const actualAbsPath = actualRelPath ? fromPosixRel(targetDir, actualRelPath) : null;
	const existsOnDisk = Boolean(actualAbsPath && fs.existsSync(actualAbsPath));

	if (existsOnDisk && actualAbsPath && actualRelPath) {
		const rawDisk = fs.readFileSync(actualAbsPath, "utf-8");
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
				fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
				writeFileAtomicSync(targetAbsPath, rawDisk);
				fs.unlinkSync(actualAbsPath);
				vacatedDirs.add(path.dirname(actualAbsPath));
				vaultIndex.allDiskMdPaths.delete(actualRelPath);
				vaultIndex.allDiskMdPaths.add(targetRelPath);
				vaultIndex.diskLhIdByPath.delete(actualRelPath);
				vaultIndex.diskLhIdByPath.set(targetRelPath, lhId);
				vaultIndex.diskByLhId.set(lhId, targetRelPath);
				manifest.entries[lhId] = {
					...manifestEntry,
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
			skipped.push({ lhId, title, relativePath: targetRelPath });
			return false;
		}

		const nextContent = composeObsidianNote({
			controlledFrontmatter: {
				lh_id: lhId,
				lh_type: lhType,
				lh_title: title,
				lh_folder: folderLabel,
				lh_updated_at: updatedAt,
				lh_managed_hash: newManagedHash,
				tags,
			},
			managedBody,
			existing: parsed,
		});

		fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
		writeFileAtomicSync(targetAbsPath, nextContent);
		if (actualRelPath !== targetRelPath) {
			fs.unlinkSync(actualAbsPath);
			vacatedDirs.add(path.dirname(actualAbsPath));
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
		};
		updated.push({ lhId, title, relativePath: targetRelPath });
		return true;
	}

	const nextContent = composeObsidianNote({
		controlledFrontmatter: {
			lh_id: lhId,
			lh_type: lhType,
			lh_title: title,
			lh_folder: folderLabel,
			lh_updated_at: updatedAt,
			lh_managed_hash: newManagedHash,
			tags,
		},
		managedBody,
		existing: null,
	});

	fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
	writeFileAtomicSync(targetAbsPath, nextContent);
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

export async function runObsidianSync(options: RunObsidianSyncOptions = {}): Promise<RunObsidianSyncResult> {
	const scope = options.scope ?? "all";
	const { obsidian } = effectiveSettings();
	const validated = validateObsidianVaultPath(obsidian.vaultPath, obsidian.rootFolder);
	if (!validated.ok) {
		return { ok: false, status: validated.status, code: validated.code, error: validated.error };
	}

	const org = stores.sourceOrganizationStore.read();
	const allSummaries = stores.chatStore.listChats();
	let targetSummaries = allSummaries;

	if (scope === "chat") {
		if (!options.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标会话 ID。" };
		}
		const match = allSummaries.find((s) => s.id === options.targetId);
		if (!match) {
			return { ok: false, status: 404, code: "chat_not_found", error: "未找到指定的学习会话。" };
		}
		targetSummaries = [match];
	} else if (scope === "folder") {
		if (!options.targetId) {
			return { ok: false, status: 400, code: "missing_target_id", error: "缺少目标文件夹 ID。" };
		}
		const folderIds = collectFolderSubtreeIds(org, options.targetId);
		if (!folderIds) {
			return { ok: false, status: 404, code: "folder_not_found", error: "未找到指定的文件夹。" };
		}
		targetSummaries = allSummaries.filter((s) => {
			const fid = org.placements[s.id]?.folderId;
			return Boolean(fid && folderIds.has(fid));
		});
	}

	const forceSet = new Set(options.forceRefreshIds ?? []);
	const manifest = readObsidianManifest();

	const created: ObsidianSyncItem[] = [];
	const updated: ObsidianSyncItem[] = [];
	const skipped: ObsidianSyncItem[] = [];
	const conflicts: ObsidianSyncConflict[] = [];
	const archived: ObsidianSyncItem[] = [];

	fs.mkdirSync(validated.targetDir, { recursive: true });
	const vaultIndex = scanVaultMarkdownFiles(validated.targetDir);
	const usedPaths = new Set<string>();
	const usedPaperDirs = new Set<string>();
	const vacatedDirs = new Set<string>();
	let manifestChanged = false;
	const syncedAt = new Date().toISOString();

	for (const summary of targetSummaries) {
		const chat = stores.chatStore.getChat(summary.id);
		if (!chat) continue;
		const title = org.placements[chat.id]?.name || chat.title || chat.id;
		const { folderId, segments } = resolveFolderSegments(org, chat.id);
		const folderLabel = segments.join("/");
		const baseName = sanitizeObsidianSegment(title, chat.id);

		if (chat.kind === "paper" && chat.paper && isPaperSectionThreadsEnabled(chat.paper)) {
			const paperData = await loadServerPaperExportData(chat, obsidian.includePaperPdf);
			const desiredPaperDirRel = resolveDeterministicPaperDirRel(
				segments,
				baseName,
				chat.id,
				usedPaperDirs,
				vaultIndex,
				validated.targetDir,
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
				targetDir: validated.targetDir,
			});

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
					targetDir: validated.targetDir,
				});
				sectionResolutions.set(sec.id, res);
				sectionRelPaths.set(sec.id, res.targetRelPath);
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
						targetDir: validated.targetDir,
					})
				: null;

			const bundle = renderSectionedPaperBundle({
				chat,
				title,
				folderPath: folderLabel,
				paperDirRel: actualPaperDirRel,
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
			});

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
					forceSet,
					manifest,
					vaultIndex,
					targetDir: validated.targetDir,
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
						forceSet,
						manifest,
						vaultIndex,
						targetDir: validated.targetDir,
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
						forceSet,
						manifest,
						vaultIndex,
						targetDir: validated.targetDir,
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
				materializeAssets(validated.targetDir, [...bundle.assets, ...paperData.assets]);
			}
			continue;
		}

		// Standard teach / practice / legacy single-stream paper session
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
			targetDir: validated.targetDir,
		});

		let legacyPaperCtx: LegacyPaperContext | undefined;
		let legacyPaperAssets: ObsidianAssetFile[] = [];
		if (chat.kind === "paper" && chat.paper) {
			const paperData = await loadServerPaperExportData(chat, obsidian.includePaperPdf);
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

		const rendered = renderObsidianLearningRecord(chat, {
			title,
			folderPath: folderLabel,
			resolveDemoKits: resolveOfflineKitBundles,
			...(legacyPaperCtx ? { paperContext: legacyPaperCtx } : {}),
		});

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
			forceSet,
			manifest,
			vaultIndex,
			targetDir: validated.targetDir,
			vacatedDirs,
			created,
			updated,
			skipped,
			conflicts,
		});
		if (changed) {
			manifestChanged = true;
			materializeAssets(validated.targetDir, [...rendered.assets, ...legacyPaperAssets]);
		}
	}

	for (const vacated of vacatedDirs) {
		cleanupEmptyDirs(vacated, validated.targetDir);
	}

	// 非破坏性归档：LearnHarness 中已删除的会话绝不物理删除 Vault 文件，仅报告并标记归档元数据
	if (scope === "all") {
		const activeChatIds = new Set(allSummaries.map((s) => s.id));
		for (const entry of Object.values(manifest.entries)) {
			const baseChatId = extractChatIdFromLhId(entry.lhId);
			if (!baseChatId || activeChatIds.has(baseChatId)) continue;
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
		writeObsidianManifest(manifest);
	}

	return {
		ok: true,
		targetDir: validated.targetDir,
		vaultName: validated.vaultName,
		created,
		updated,
		skipped,
		conflicts,
		archived,
		syncedAt,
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
