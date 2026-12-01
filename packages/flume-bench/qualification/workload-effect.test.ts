import assert from "node:assert/strict";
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

async function heldOnAnotherThread(
	t: TestContext,
	path: string,
	holdMs: number,
) {
	const holder = new Worker(
		`const { DatabaseSync } = require("node:sqlite");
		const { parentPort, workerData } = require("node:worker_threads");
		const db = new DatabaseSync(workerData.path);
		db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
		parentPort.postMessage("held");
		setTimeout(() => db.close(), workerData.holdMs);`,
		{ eval: true, workerData: { path, holdMs } },
	);
	t.after(() => holder.terminate());

	await once(holder, "message");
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

			assert.equal(await receipts.commit(1, new AbortController().signal), true);
		});
	});

	describe("when the delivery was aborted", () => {
		test("commits while no other worker holds the write lock", async (t) => {
			using receipts = new EffectReceipts(serviceDatabase(t));
			const delivery = new AbortController();
			delivery.abort(new Error("worker stopped"));

			const committed = await receipts.commit(1, delivery.signal);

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

		test("rejects with the delivery's abort reason while the lock outlasts it", async (t) => {
			const path = serviceDatabase(t);
			using receipts = new EffectReceipts(path);
			using _other = lockedBy(path);
			const delivery = new AbortController();
			const deadline = new Error("handler deadline");
			setImmediate(() => delivery.abort(deadline));

			const commit = receipts.commit(1, delivery.signal);

			await assert.rejects(commit, (error) => error === deadline);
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
