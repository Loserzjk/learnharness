import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { setMineruPreparseSettingsProvider } from "../agent/subagents/mineru-preparse.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { effectiveSettings } from "./stores.ts";

// Wire server composition seams so any route importing src/server reads live
// settings and file-access policy fresh per pre-parse operation.
setFileAccessPolicy(fileAccessPolicy);
setMineruPreparseSettingsProvider(() => effectiveSettings().agent.mineru);

export {
	MAX_PREPARSE_SCAN_FILES,
	abortPreparseJob,
	activePreparseActivities,
	createMineruPreparseManager,
	getMineruPreparseManager,
	refreshMineruPreparseQueue,
	type ActivePreparseActivity,
	type EnqueueErrorEntry,
	type EnqueuePathsInput,
	type EnqueuePreparseResult,
	type EnqueueSkippedEntry,
	type EnqueueUploadFile,
	type MineruPreparseManager,
} from "../agent/subagents/mineru-preparse.ts";
