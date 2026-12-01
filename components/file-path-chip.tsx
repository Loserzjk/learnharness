import React, { Fragment } from "react";
import {
	AlertCircleIcon,
	CheckIcon,
	ClockIcon,
	File,
	FileArchive,
	FileAudio,
	FileCode,
	FileImage,
	FileSpreadsheet,
	FileText,
	FileVideo,
	Folder,
	Loader2Icon,
} from "lucide-react";
import {
	filePathLabel,
	formatMineruProgressLabel,
	isDirectoryReference,
	parseComposerTokens,
	type MineruFileChipStatus,
	type MineruProgress,
} from "@/src/core";
import { CitationChip } from "./citation-chip";

function fileIcon(label: string) {
	const extension = label.split(".").at(-1)?.toLowerCase();
	if (/^(png|jpe?g|gif|webp|svg|bmp|tiff?|avif|heic)$/.test(extension ?? "")) return FileImage;
	if (/^(mp3|wav|ogg|flac|m4a|aac)$/.test(extension ?? "")) return FileAudio;
	if (/^(mp4|mov|webm|mkv|avi)$/.test(extension ?? "")) return FileVideo;
	if (/^(zip|gz|tar|bz2|xz|7z|rar)$/.test(extension ?? "")) return FileArchive;
	if (/^(csv|tsv|xlsx?|ods)$/.test(extension ?? "")) return FileSpreadsheet;
	if (/^(js|jsx|ts|tsx|py|rb|rs|go|c|cpp|h|java|json|html|css|sh|yaml|yml)$/.test(extension ?? "")) return FileCode;
	if (/^(pdf|txt|md|mdx|rtf|docx?|odt|tex|epub)$/.test(extension ?? "")) return FileText;
	return File;
}

export interface FilePathChipProps {
	path: string;
	/** Editors can make the chip atomic; transcript renderers can omit this. */
	contentEditable?: false;
	className?: string;
	/** Optional live MinerU pre-parse state (composer chips only). */
	preparseStatus?: MineruFileChipStatus;
	preparseError?: string;
	preparseProgress?: MineruProgress;
}

function formatChipProgressSuffix(progress: MineruProgress): string {
	if (progress.completed !== undefined && progress.total !== undefined && progress.unit) {
		const pct = progress.percent !== undefined ? ` (${progress.percent}%)` : "";
		const detail = progress.detail ? ` · ${progress.detail}` : "";
		return `${progress.completed}/${progress.total} ${progress.unit}${pct}${detail}`;
	}
	return formatMineruProgressLabel(progress);
}

function preparseStatusMeta(
	status: MineruFileChipStatus | undefined,
	error?: string,
	progress?: MineruProgress,
): { titleSuffix: string; icon: React.ReactNode } | null {
	if (!status || status === "idle") return null;
	if (status === "queued") {
		return {
			titleSuffix: progress
				? `MinerU pre-parse queued: ${formatChipProgressSuffix(progress)}`
				: "MinerU pre-parse queued",
			icon: <ClockIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />,
		};
	}
	if (status === "running") {
		return {
			titleSuffix: progress
				? `MinerU pre-parsing: ${formatChipProgressSuffix(progress)}`
				: "MinerU pre-parsing…",
			icon: <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin text-muted-foreground" />,
		};
	}
	if (status === "cached") {
		return {
			titleSuffix: "MinerU cached",
			icon: <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />,
		};
	}
	return {
		titleSuffix: error ? `MinerU pre-parse failed: ${error}` : "MinerU pre-parse failed",
		icon: <AlertCircleIcon aria-hidden="true" className="size-3 shrink-0 text-destructive" />,
	};
}

/** Pure presentation: no links, open actions, HTML injection or path probing. */
export function FilePathChip({
	path,
	contentEditable,
	className,
	preparseStatus,
	preparseError,
	preparseProgress,
}: FilePathChipProps) {
	const label = filePathLabel(path);
	const Icon = isDirectoryReference(path) ? Folder : fileIcon(label);
	const statusMeta = preparseStatusMeta(preparseStatus, preparseError, preparseProgress);
	const title = statusMeta ? `${path} — ${statusMeta.titleSuffix}` : path;
	const showProgressAttrs = Boolean(statusMeta && (preparseStatus === "running" || preparseStatus === "queued") && preparseProgress);
	return (
		<span
			role="img"
			aria-label={path}
			title={title}
			contentEditable={contentEditable}
			data-preparse-status={statusMeta ? preparseStatus : undefined}
			data-preparse-stage={showProgressAttrs ? preparseProgress?.stage : undefined}
			data-preparse-percent={
				showProgressAttrs && preparseProgress?.percent !== undefined
					? String(preparseProgress.percent)
					: undefined
			}
			className={`inline-flex max-w-full items-center gap-1 rounded border bg-muted/50 px-1.5 py-0.5 align-middle text-sm${className ? ` ${className}` : ""}`}
		>
			<Icon aria-hidden="true" className="size-3.5 shrink-0" />
			<span className="min-w-0 truncate">{label}</span>
			{statusMeta?.icon}
		</span>
	);
}

/** Ordinary learner text stays ordinary text; only quoted paths and tutor
 *  citations become chips. */
export function PathText({ text }: { text: string }) {
	return (
		<>
			{parseComposerTokens(text).map((part) => (
				<Fragment key={part.start}>
					{part.kind === "path" ? <FilePathChip path={part.path} />
						: part.kind === "citation" ? <CitationChip citation={part.citation} variant="transcript" />
						: part.text}
				</Fragment>
			))}
		</>
	);
}
