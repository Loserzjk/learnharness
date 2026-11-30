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

const [{ chatStore }, { jobStore }, { activityFeed }, { setJobRespawn }] = await Promise.all([
	import("../src/store/chats.ts"),
	import("../src/store/jobs.ts"),
	import("../src/server/observability.ts"),
	import("../src/server/jobs.ts"),
]);

after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

test("activityFeed gathers cross-chat jobs without repeating a full-store listing per chat", () => {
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
		assert.equal(listAllJobsCalls, 1, "the feed gathers job records from one whole-store listing");
		assert.deepEqual(feed.jobs.map((job) => job.id), [running.id]);
		assert.equal(feed.jobs[0]?.title, "feed chat 0");
	} finally {
		jobStore.listJobs = originalListJobs;
		jobStore.listAllJobs = originalListAllJobs;
		jobStore.updateJob(running.id, { status: "done" });
	}
});

test("production activity feed shares its full-store listing with stale-job recovery", () => {
	const recoveredChat = chatStore.createChat("recovery legacy result");
	const recoverable = jobStore.createJob({ kind: "research", chatId: recoveredChat.id, toolCallId: "recovery-legacy-result" });
	jobStore.updateJob(recoverable.id, { result: { brief: "Recovered", sources: [] } });

	for (let index = 0; index < 12; index++) {
		const chat = chatStore.createChat(`recovery chat ${index}`);
		const job = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: `recovery-${index}` });
		jobStore.updateJob(job.id, { status: "done" });
	}

	let listAllJobsCalls = 0;
	const originalListAllJobs = jobStore.listAllJobs;
	jobStore.listAllJobs = () => {
		listAllJobsCalls++;
		return originalListAllJobs();
	};

	const originalNodeEnv = process.env.NODE_ENV;
	Reflect.set(process.env, "NODE_ENV", "production");
	try {
		const globals = globalThis as typeof globalThis & { __lhWakePipeline?: { lastSweepAt: number } };
		if (globals.__lhWakePipeline) globals.__lhWakePipeline.lastSweepAt = 0;
		setJobRespawn(() => {});
		const feed = activityFeed();
		assert.equal(listAllJobsCalls, 1, "recovery and feed composition share one full-store listing");
		assert.equal(jobStore.getJob(recoverable.id)?.status, "done", "recovery normalizes the persisted legacy result");
		assert.equal(feed.jobs.some((job) => job.id === recoverable.id), false, "the feed reflects recovery from the same listing");
		assert.deepEqual(feed.jobs, []);
	} finally {
		jobStore.listAllJobs = originalListAllJobs;
		if (originalNodeEnv === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
		else Reflect.set(process.env, "NODE_ENV", originalNodeEnv);
		setJobRespawn(() => {});
	}
});
