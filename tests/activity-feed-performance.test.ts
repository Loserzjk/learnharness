/**
 * Regression coverage for the activity feed's whole-store job lookup.
 * Isolated data keeps the operation-count assertion independent of the
 * developer's real chat and job history.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "learnharness-activity-feed-"));
process.env.LH_DATA_DIR = dataRoot;
Reflect.set(process.env, "NODE_ENV", "test");

const [{ chatStore }, { jobStore }, { activityFeed }, { recoverStaleJobs, setJobRespawn }] = await Promise.all([
	import("../src/store/chats.ts"),
	import("../src/store/jobs.ts"),
	import("../src/server/observability.ts"),
	import("../src/server/jobs.ts"),
]);

after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

test("activityFeed gathers cross-chat jobs without repeating a full-store read per chat", () => {
	const chats = Array.from({ length: 12 }, (_, index) => chatStore.createChat(`feed chat ${index}`));
	const running = jobStore.createJob({ kind: "research", chatId: chats[0]!.id, toolCallId: "feed-running" });
	const done = jobStore.createJob({ kind: "demo", chatId: chats[1]!.id, toolCallId: "feed-done" });
	jobStore.updateJob(done.id, { status: "done" });

	let listJobsCalls = 0;
	let listAllJobsCalls = 0;
	const originalListJobs = jobStore.listJobs;
	const originalListAllJobs = jobStore.listAllJobs;
	jobStore.listJobs = (chatId) => {
		listJobsCalls++;
		return originalListJobs(chatId);
	};
	jobStore.listAllJobs = () => {
		listAllJobsCalls++;
		return originalListAllJobs();
	};

	try {
		const feed = activityFeed();
		assert.equal(listJobsCalls, 0, "a whole-app feed must not query jobs once per chat");
		assert.equal(listAllJobsCalls, 1, "the feed gathers job records from one whole-store snapshot");
		assert.deepEqual(feed.jobs.map((job) => job.id), [running.id]);
		assert.equal(feed.jobs[0]?.title, "feed chat 0");
	} finally {
		jobStore.listJobs = originalListJobs;
		jobStore.listAllJobs = originalListAllJobs;
		jobStore.updateJob(running.id, { status: "done" });
	}
});

test("stale-job recovery checks one whole-store snapshot instead of scanning once per chat", () => {
	for (let index = 0; index < 12; index++) {
		const chat = chatStore.createChat(`recovery chat ${index}`);
		const job = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: `recovery-${index}` });
		jobStore.updateJob(job.id, { status: "done" });
	}

	let listJobsCalls = 0;
	let listAllJobsCalls = 0;
	const originalListJobs = jobStore.listJobs;
	const originalListAllJobs = jobStore.listAllJobs;
	jobStore.listJobs = (chatId) => {
		listJobsCalls++;
		return originalListJobs(chatId);
	};
	jobStore.listAllJobs = () => {
		listAllJobsCalls++;
		return originalListAllJobs();
	};

	try {
		const globals = globalThis as typeof globalThis & { __lhWakePipeline?: { lastSweepAt: number } };
		if (globals.__lhWakePipeline) globals.__lhWakePipeline.lastSweepAt = 0;
		setJobRespawn(() => {});
		recoverStaleJobs();
		assert.equal(listJobsCalls, 0, "recovery must not query the same job directory once per chat");
		assert.equal(listAllJobsCalls, 1, "recovery inspects a single whole-store snapshot");
	} finally {
		jobStore.listJobs = originalListJobs;
		jobStore.listAllJobs = originalListAllJobs;
		setJobRespawn(() => {});
	}
});
