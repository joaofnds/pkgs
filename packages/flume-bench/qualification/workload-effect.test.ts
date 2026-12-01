import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, type TestContext, test } from "node:test";
import { Worker } from "node:worker_threads";
import { createServiceDatabase, EffectReceipts } from "./workload-effect";

function serviceDatabase(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "workload-effect-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "ship.sqlite");
	createServiceDatabase(path);

	return path;
}

function lockedBy(path: string) {
	const writer = new DatabaseSync(path);
	writer.exec("BEGIN IMMEDIATE");

	return writer;
}

async function onAnotherThread(
	t: TestContext,
	path: string,
	lock: string,
	holdMs: number,
) {
	const holder = new Worker(
		`const { DatabaseSync } = require("node:sqlite");
		const { parentPort, workerData } = require("node:worker_threads");
		const db = new DatabaseSync(workerData.path);
		db.exec(workerData.lock);
		parentPort.postMessage("held");
		setTimeout(() => db.close(), workerData.holdMs);`,
		{ eval: true, workerData: { path, lock, holdMs } },
	);
	t.after(() => holder.terminate());

	await once(holder, "message");
}

function heldOnAnotherThread(t: TestContext, path: string, holdMs: number) {
	return onAnotherThread(
		t,
		path,
		"PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE",
		holdMs,
	);
}

function writeLockedOnAnotherThread(
	t: TestContext,
	path: string,
	holdMs: number,
) {
	return onAnotherThread(t, path, "BEGIN IMMEDIATE", holdMs);
}

function refuseWrites(path: string, message: string) {
	using db = new DatabaseSync(path);
	db.exec(
		`CREATE TRIGGER refuse BEFORE INSERT ON completed BEGIN SELECT RAISE(ABORT, '${message}'); END`,
	);
}

describe("EffectReceipts", () => {
	test("commits a new receipt", async (t) => {
		using receipts = new EffectReceipts(serviceDatabase(t));
		assert.equal(await receipts.commit(1, new AbortController().signal), true);
	});

	test("reports a repeated receipt as already committed", async (t) => {
		using receipts = new EffectReceipts(serviceDatabase(t));
		const { signal } = new AbortController();

		await receipts.commit(1, signal);

		assert.equal(await receipts.commit(1, signal), false);
	});

	describe("when another worker holds the database while it opens", () => {
		test("opens once the other worker lets go", async (t) => {
			const path = serviceDatabase(t);
			await heldOnAnotherThread(t, path, 50);

			using receipts = new EffectReceipts(path);

			assert.equal(
				await receipts.commit(1, new AbortController().signal),
				true,
			);
		});
	});

	describe("when the deadline has passed", () => {
		test("commits while no other worker holds the write lock", async (t) => {
			using receipts = new EffectReceipts(serviceDatabase(t));
			const deadline = new AbortController();
			deadline.abort(new Error("handler deadline"));

			const committed = await receipts.commit(1, deadline.signal);

			assert.equal(committed, true);
		});
	});

	describe("when another worker holds the write lock", () => {
		test("commits once the other worker's transaction ends", async (t) => {
			const path = serviceDatabase(t);
			using receipts = new EffectReceipts(path);
			using other = lockedBy(path);
			setImmediate(() => other.exec("COMMIT"));

			const committed = await receipts.commit(1, new AbortController().signal);

			assert.equal(committed, true);
		});

		test("keeps the event loop running while it waits", async (t) => {
			const path = serviceDatabase(t);
			using receipts = new EffectReceipts(path);
			await writeLockedOnAnotherThread(t, path, 50);
			let turned = false;
			setImmediate(() => {
				turned = true;
			});

			await receipts.commit(1, new AbortController().signal);

			assert.equal(turned, true);
		});

		test("rejects with the deadline's reason while the lock outlasts it", async (t) => {
			const path = serviceDatabase(t);
			using receipts = new EffectReceipts(path);
			using _other = lockedBy(path);
			const deadline = new AbortController();
			const expired = new Error("handler deadline");
			setImmediate(() => deadline.abort(expired));

			const commit = receipts.commit(1, deadline.signal);

			await assert.rejects(commit, (error) => error === expired);
		});
	});

	describe("when the committing process is killed", () => {
		test("keeps the receipt it committed", async (t) => {
			const path = serviceDatabase(t);
			const killed = spawnSync(
				process.execPath,
				[
					"-e",
					`const { EffectReceipts } = require(process.argv[1]);
					new EffectReceipts(process.argv[2])
						.commit(1, new AbortController().signal)
						.then(() => process.kill(process.pid, "SIGKILL"));`,
					require.resolve("./workload-effect"),
					path,
				],
				{ timeout: 5000 },
			);
			assert.equal(killed.signal, "SIGKILL");
			using receipts = new EffectReceipts(path);

			const committed = await receipts.commit(1, new AbortController().signal);

			assert.equal(committed, false);
		});
	});

	describe("when the write fails for another reason", () => {
		test("rejects with the database's error", async (t) => {
			const path = serviceDatabase(t);
			refuseWrites(path, "refused");
			using receipts = new EffectReceipts(path);

			const commit = receipts.commit(1, new AbortController().signal);

			await assert.rejects(commit, { message: "refused" });
		});
	});
});
