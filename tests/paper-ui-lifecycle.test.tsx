/**
 * Paper UI lifecycle render tests (Ticket 02):
 * - PaperPickerControl local path input + cache selection
 * - startDraftSession with sourcePath & actionable MinerU disabled/unavailable error
 * - PaperStatusBanner parsing progress + cancel, error + retry + replace, and post-reading lock
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";
import { DraftShell, startDraftSession } from "../components/new-session.tsx";
import { SessionStarter } from "../components/start-session.ts";
import { PaperStatusBanner } from "../components/paper-status-banner.tsx";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
const storageMap = new Map<string, string>();

beforeEach(() => {
	storageMap.clear();
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: {
			getItem: (k: string) => storageMap.get(k) ?? null,
			setItem: (k: string, v: string) => storageMap.set(k, v),
			removeItem: (k: string) => storageMap.delete(k),
		},
	});
});

afterEach(() => {
	if (originalStorage) Object.defineProperty(globalThis, "sessionStorage", originalStorage);
	else Reflect.deleteProperty(globalThis, "sessionStorage");
});

describe("Ticket 02 — Slice 4: Paper UI progress, cancel, retry/replace & MinerU gate", () => {
	it("startDraftSession extracts dropped/attached local PDF/md/dir path in paper mode and surfaces MinerU gate error", async () => {
		const posted: unknown[] = [];
		const okFetch: typeof fetch = (async (_url, init) => {
			posted.push(JSON.parse(String(init?.body ?? "{}")));
			return new Response(JSON.stringify({ id: "chat_paper_1", title: "raw-paper" }), { status: 200 });
		}) as typeof fetch;

		const target = await startDraftSession(
			"`/tmp/raw-paper.pdf` 重点看第3节公式",
			okFetch,
			"paper",
			undefined,
			new SessionStarter(),
			undefined,
			undefined,
		);
		assert.equal(target, "/chat/chat_paper_1");
		assert.deepEqual(posted[0], {
			title: "重点看第3节公式",
			kind: "paper",
			paper: { sourcePath: "/tmp/raw-paper.pdf" },
		});

		const gateFetch: typeof fetch = (async () =>
			new Response(
				JSON.stringify({
					code: "mineru_disabled",
					error: "MinerU preprocessing is disabled. Enable MinerU in Settings → Agent → Tools → MinerU.",
				}),
				{ status: 409 },
			)) as typeof fetch;

		await assert.rejects(
			() =>
				startDraftSession(
					"`/tmp/raw-paper.pdf`",
					gateFetch,
					"paper",
					undefined,
					new SessionStarter(),
					undefined,
					undefined,
				),
			(err: Error & { code?: string }) => {
				assert.match(err.message, /MinerU/);
				assert.equal(err.code, "mineru_disabled");
				return true;
			},
		);
	});

	it("DraftShell in paper mode enables send for attached file path and renders actionable MinerU settings guidance on gate error", () => {
		const html = renderWithInteractionLayers(
			<DraftShell
				busy={false}
				text="`/tmp/raw-paper.pdf`"
				onChange={() => {}}
				onSend={() => {}}
				mode="paper"
				startError="MinerU preprocessing is disabled. Enable MinerU in Settings → Agent → Tools → MinerU."
				startErrorCode="mineru_disabled"
			/>,
		);
		assert.match(html, /data-testid="paper-picker-trigger"/);
		assert.match(html, /MinerU preprocessing is disabled/);
		assert.match(html, /href="\/settings"/);
	});

	it("PaperStatusBanner renders parsing progress + cancel, and error + retry + replace (locked once reading starts)", () => {
		const parsingHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "parsing",
					jobId: "job-1",
				}}
				job={{
					id: "job-1",
					sourcePath: "/tmp/paper.pdf",
					displayName: "paper.pdf",
					tier: "standard",
					source: "manual",
					upload: false,
					status: "running",
					createdAt: new Date().toISOString(),
					activity: "mineru (standard): extracting layout 2/5",
				}}
				readingStarted={false}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.match(parsingHtml, /data-testid="paper-parsing-banner"/);
		assert.match(parsingHtml, /extracting layout 2\/5/);
		assert.match(parsingHtml, /data-testid="paper-parse-progress"/);
		assert.match(parsingHtml, /role="progressbar"/);
		assert.match(parsingHtml, /aria-valuenow="40"/);
		assert.match(parsingHtml, /width:40%/);
		assert.match(parsingHtml, /data-testid="paper-cancel-parse"/);
		assert.match(parsingHtml, /取消解析/);

		const indeterminateHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "parsing",
					jobId: "job-2",
				}}
				job={{
					id: "job-2",
					sourcePath: "/tmp/paper.pdf",
					displayName: "paper.pdf",
					tier: "standard",
					source: "manual",
					upload: false,
					status: "queued",
					createdAt: new Date().toISOString(),
					activity: "queued (standard)",
				}}
				readingStarted={false}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.match(indeterminateHtml, /data-testid="paper-parse-progress"/);
		assert.match(indeterminateHtml, /role="progressbar"/);
		assert.doesNotMatch(indeterminateHtml, /aria-valuenow=/);
		assert.match(indeterminateHtml, /animate-pulse/);

		const errorHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "error",
					error: "PDF is password-protected.",
				}}
				readingStarted={false}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.match(errorHtml, /data-testid="paper-error-banner"/);
		assert.match(errorHtml, /PDF is password-protected/);
		assert.match(errorHtml, /data-testid="paper-retry-parse"/);
		assert.match(errorHtml, /重试解析/);
		assert.match(errorHtml, /data-testid="paper-replace-open"/);
		assert.match(errorHtml, /更换主论文/);

		const lockedHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "error",
					error: "Some error",
				}}
				readingStarted={true}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.doesNotMatch(lockedHtml, /data-testid="paper-replace-open"/);
	});

	it("PaperStatusBanner consumes structured progress and renders live 1s elapsed timer during parsing", () => {
		const startedAt = new Date(Date.now() - 12_000).toISOString();
		const structuredHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "parsing",
					jobId: "job-struct-1",
				}}
				job={{
					id: "job-struct-1",
					sourcePath: "/tmp/paper.pdf",
					displayName: "paper.pdf",
					tier: "standard",
					source: "manual",
					upload: false,
					status: "running",
					createdAt: startedAt,
					startedAt,
					// Deliberately omit percentage from activity to verify structured progress takes priority
					activity: "mineru (standard): preprocessing",
					progress: {
						stage: "parsing",
						label: "Parsing 10/20 pages",
						percent: 50,
						completed: 10,
						total: 20,
						unit: "pages",
						detail: "Layout",
					},
				}}
				readingStarted={false}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.match(structuredHtml, /Parsing 10\/20 pages \(50%\) · Layout/);
		assert.match(structuredHtml, /aria-valuenow="50"/);
		assert.match(structuredHtml, /width:50%/);
		assert.match(structuredHtml, /data-testid="paper-parse-elapsed"/);
		assert.match(structuredHtml, /\b1[23]s\b/);

		const connectingHtml = renderToStaticMarkup(
			<PaperStatusBanner
				paper={{
					source: { kind: "pdf", sourcePath: "/tmp/paper.pdf", label: "paper.pdf" },
					status: "parsing",
					jobId: "job-struct-2",
				}}
				job={{
					id: "job-struct-2",
					sourcePath: "/tmp/paper.pdf",
					displayName: "paper.pdf",
					tier: "standard",
					source: "manual",
					upload: false,
					status: "running",
					createdAt: startedAt,
					startedAt,
					activity: "mineru (standard): connecting",
					progress: {
						stage: "connecting",
						label: "Connecting to MinerU service…",
					},
				}}
				readingStarted={false}
				busy={false}
				onCancel={() => {}}
				onRetry={() => {}}
				onReplace={() => {}}
			/>,
		);
		assert.match(connectingHtml, /Connecting to MinerU service…/);
		assert.doesNotMatch(connectingHtml, /aria-valuenow=/);
		assert.match(connectingHtml, /animate-pulse/);
	});
});
