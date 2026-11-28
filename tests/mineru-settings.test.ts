import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	DEFAULT_MINERU_SETTINGS,
	MINERU_TIERS,
	effectiveMineruTierForPath,
	isMineruFlashDocumentPath,
	isMineruFlashOnlyPath,
	isMineruImagePath,
	isMineruPdfPath,
	isMineruSupportedPath,
	resolveSettings,
	sanitizeMineruSettings,
	sanitizeUserSettings,
	FACTORY_SETTINGS,
} from "../src/core/index.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import {
	composeMineruAutoPreparse,
	composeMineruAutoStart,
	composeMineruEnabled,
	composeMineruExecutablePath,
	composeMineruPreparseConcurrency,
	composeMineruPythonPath,
	composeMineruTier,
} from "../components/settings/agent-section.tsx";

describe("MinerU contracts & format classification", () => {
	it("classifies PDFs, raster images, Flash-only Office/HTML/e-books, and CSV/TSV accurately", () => {
		assert.deepEqual([...MINERU_TIERS], ["flash", "basic", "standard", "advanced"]);
		assert.equal(isMineruPdfPath("/course/Lecture.PDF"), true);
		assert.equal(isMineruPdfPath("/course/slides.pptx"), false);
		assert.equal(isMineruImagePath("diagram.PNG"), true);
		assert.equal(isMineruFlashDocumentPath("deck.PPTX"), true);
		assert.equal(isMineruFlashDocumentPath("data.csv"), false);
		assert.equal(isMineruFlashOnlyPath("data.tsv"), true);
		assert.equal(isMineruSupportedPath("book.epub"), true);
		assert.equal(isMineruSupportedPath("notes.md"), false);
		assert.equal(effectiveMineruTierForPath("slides.pptx", "advanced"), "flash");
		assert.equal(effectiveMineruTierForPath("paper.pdf", "advanced"), "advanced");
		assert.equal(effectiveMineruTierForPath("scan.jpg", "basic"), "basic");
	});
});

describe("MinerU settings sanitization, resolution, validation, and compose helpers", () => {
	it("keeps FACTORY_SETTINGS.agent untouched while resolveSettings fills DEFAULT_MINERU_SETTINGS", () => {
		assert.deepEqual(FACTORY_SETTINGS.agent, { workerRequestConcurrency: 8 });
		const resolved = resolveSettings(null);
		assert.deepEqual(resolved.agent.mineru, DEFAULT_MINERU_SETTINGS);

		const overridden = resolveSettings({
			version: 1,
			agent: {
				mineru: {
					enabled: false,
					tier: "flash",
					autoStartServer: false,
					autoPreparse: false,
					preparseConcurrency: 3,
					pythonPath: "/opt/py",
				},
			},
		});
		assert.deepEqual(overridden.agent.mineru, {
			enabled: false,
			tier: "flash",
			autoStartServer: false,
			autoPreparse: false,
			preparseConcurrency: 3,
			pythonPath: "/opt/py",
		});
	});

	it("sanitizeMineruSettings and sanitizeSettings strip invalid fields cleanly", () => {
		assert.deepEqual(
			sanitizeMineruSettings({
				enabled: "yes",
				tier: "bogus",
				autoStartServer: false,
				autoPreparse: "nope",
				preparseConcurrency: 9,
				executablePath: "  /usr/local/bin/mineru  ",
				pythonPath: "bad\0path",
			}),
			{ autoStartServer: false, preparseConcurrency: 4, executablePath: "/usr/local/bin/mineru" },
		);
		assert.deepEqual(
			sanitizeMineruSettings({
				autoPreparse: false,
				preparseConcurrency: 0,
			}),
			{ autoPreparse: false },
		);
		const sanitizedRecord = sanitizeUserSettings({
			version: 1,
			agent: { mineru: { enabled: true, tier: "advanced", pythonPath: "  " } },
		});
		assert.deepEqual(sanitizedRecord?.agent?.mineru, { enabled: true, tier: "advanced" });
	});

	it("parseAgentSettingsBody accepts valid mineru settings and rejects invalid shapes", () => {
		const valid = parseAgentSettingsBody({
			mineru: {
				enabled: true,
				tier: "basic",
				autoStartServer: false,
				autoPreparse: false,
				preparseConcurrency: 2,
				executablePath: " /bin/mineru ",
				pythonPath: "   ",
			},
		});
		assert.ok(valid.ok);
		assert.deepEqual(valid.settings.mineru, {
			enabled: true,
			tier: "basic",
			autoStartServer: false,
			autoPreparse: false,
			preparseConcurrency: 2,
			executablePath: "/bin/mineru",
		});

		assert.equal(parseAgentSettingsBody({ mineru: "bad" }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { enabled: 1 } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { tier: "ultra" } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { autoStartServer: "true" } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { autoPreparse: "yes" } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { preparseConcurrency: 0 } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { preparseConcurrency: 5 } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { preparseConcurrency: 2.5 } }).ok, false);
		assert.equal(parseAgentSettingsBody({ mineru: { pythonPath: "foo\0bar" } }).ok, false);
	});

	it("UI compose helpers update only the targeted MinerU field and clear blank paths", () => {
		let agent = composeMineruEnabled(undefined, false);
		assert.deepEqual(agent.mineru, { enabled: false });
		agent = composeMineruTier(agent, "flash");
		assert.deepEqual(agent.mineru, { enabled: false, tier: "flash" });
		agent = composeMineruAutoStart(agent, true);
		assert.deepEqual(agent.mineru, { enabled: false, tier: "flash", autoStartServer: true });
		agent = composeMineruAutoPreparse(agent, false);
		assert.deepEqual(agent.mineru, { enabled: false, tier: "flash", autoStartServer: true, autoPreparse: false });
		const badConc = composeMineruPreparseConcurrency(agent, "5");
		assert.equal(badConc.ok, false);
		const badDecimal = composeMineruPreparseConcurrency(agent, "2.5");
		assert.equal(badDecimal.ok, false);
		const goodConc = composeMineruPreparseConcurrency(agent, "3");
		assert.ok(goodConc.ok);
		assert.equal(goodConc.settings.mineru?.preparseConcurrency, 3);
		const clearedConc = composeMineruPreparseConcurrency(goodConc.settings, " ");
		assert.ok(clearedConc.ok);
		assert.equal(clearedConc.settings.mineru?.preparseConcurrency, undefined);
		agent = composeMineruExecutablePath(agent, " D:\\MinerU_CLI\\bin\\mineru.exe ");
		assert.equal(agent.mineru?.executablePath, "D:\\MinerU_CLI\\bin\\mineru.exe");
		agent = composeMineruExecutablePath(agent, "   ");
		assert.equal(agent.mineru?.executablePath, undefined);
		agent = composeMineruPythonPath(agent, " /usr/bin/python3 ");
		assert.equal(agent.mineru?.pythonPath, "/usr/bin/python3");
		agent = composeMineruPythonPath(agent, "");
		assert.equal(agent.mineru?.pythonPath, undefined);
	});
});
