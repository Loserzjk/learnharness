import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Return whether every instruction source is rooted under the approved Codex
 * home directory. Project-level instruction files are not allowed for a
 * LearnHarness learning request.
 */
export function instructionSourcesAreGlobal(sources: unknown, codexHome: string): sources is string[] {
	if (!Array.isArray(sources)) return false;
	const root = resolve(codexHome);
	return sources.every((source) => {
		if (typeof source !== "string" || !isAbsolute(source)) return false;
		const rel = relative(root, resolve(source));
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	});
}
