export async function copyTextToClipboard(text: string): Promise<boolean> {
	try {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		/* fall through */
	}
	return false;
}

export type OpenFolderClientResult =
	| { ok: true; dirPath: string }
	| { ok: false; copied: boolean; dirPath?: string; error: string };

export async function requestOpenMineruFolder(
	target: { cacheKey: string } | { chatId: string },
	fallbackDirPath?: string,
): Promise<OpenFolderClientResult> {
	try {
		const res = await fetch("/api/mineru/open-folder", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(target),
		});
		const data = (await res.json().catch(() => null)) as {
			ok?: boolean;
			fallbackCopy?: boolean;
			dirPath?: string;
			error?: string;
		} | null;
		if (res.ok && data?.ok && data.dirPath) {
			return { ok: true, dirPath: data.dirPath };
		}
		const dirPath = data?.dirPath ?? fallbackDirPath;
		const error = data?.error ?? `Request failed (${res.status})`;
		const copied = dirPath && (data?.fallbackCopy || !res.ok) ? await copyTextToClipboard(dirPath) : false;
		return { ok: false, copied, ...(dirPath ? { dirPath } : {}), error };
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		const copied = fallbackDirPath ? await copyTextToClipboard(fallbackDirPath) : false;
		return { ok: false, copied, ...(fallbackDirPath ? { dirPath: fallbackDirPath } : {}), error };
	}
}

export type OpenFolderFeedback =
	| { kind: "opened"; message: string }
	| { kind: "copied"; message: string }
	| { kind: "error"; message: string };

export function formatOpenFolderFeedback(
	result: OpenFolderClientResult,
	options?: {
		fallbackDirPath?: string;
		locale?: "en" | "zh";
	},
): OpenFolderFeedback {
	const locale = options?.locale ?? "en";
	if (result.ok) {
		return {
			kind: "opened",
			message: locale === "zh" ? "已打开解析文件夹" : `Opened folder: ${result.dirPath}`,
		};
	}
	const dirPath = result.dirPath ?? options?.fallbackDirPath;
	if (result.copied && dirPath) {
		return {
			kind: "copied",
			message:
				locale === "zh"
					? `无法直接打开，已复制路径：${dirPath}`
					: `${result.error} Copied path to clipboard: ${dirPath}`,
		};
	}
	return { kind: "error", message: result.error };
}
