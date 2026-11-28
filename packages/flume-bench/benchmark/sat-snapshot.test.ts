import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { confirmedPerSecond, takeSnapshot } from "./sat-snapshot";
import type { MainToWorker, WorkerToMain } from "./sat-types";

class Consumer extends EventEmitter {
	readonly requests: MainToWorker[] = [];
	postMessage(message: MainToWorker) {
		this.requests.push(message);
	}
	report(message: WorkerToMain) {
		this.emit("message", message);
	}
}

const failure = new Promise<never>(() => {});

test("each rate uses the same consumer's two confirmed counters and their actual timestamps", async () => {
	const fast = new Consumer();
	const delayed = new Consumer();
	const start = takeSnapshot([fast, delayed], 1, failure);
	fast.report({
		type: "snapshot",
		round: 1,
		processed: 3,
		timeMs: 100,
		acknowledged: 3,
	});
	delayed.report({
		type: "snapshot",
		round: 1,
		processed: 70,
		timeMs: 170,
		acknowledged: 70,
	});

	const end = takeSnapshot([delayed, fast], 2, failure);
	// A periodic backlog update and an old reply arrive before the actual endpoint.
	fast.report({ type: "stat", published: 0, processed: 100 });
	delayed.report({
		type: "snapshot",
		round: 1,
		processed: 70,
		timeMs: 170,
		acknowledged: 70,
	});
	delayed.report({
		type: "snapshot",
		round: 2,
		processed: 220,
		timeMs: 920,
		acknowledged: 220,
	});
	fast.report({
		type: "snapshot",
		round: 2,
		processed: 203,
		timeMs: 2100,
		acknowledged: 403,
	});

	assert.equal(confirmedPerSecond(await start, await end), 300);
	assert.equal(confirmedPerSecond(await start, await end, "acknowledged"), 400);
	for (const consumer of [fast, delayed]) {
		assert.deepEqual(consumer.requests, [
			{ type: "snapshot", round: 1 },
			{ type: "snapshot", round: 2 },
		]);
		assert.equal(consumer.listenerCount("message"), 0);
	}
});

test("a missing endpoint fails the whole barrier and detaches its listeners", async () => {
	const ready = new Consumer();
	const silent = new Consumer();
	const snapshot = takeSnapshot([ready, silent], 1, failure, 10);
	ready.report({
		type: "snapshot",
		round: 1,
		processed: 0,
		timeMs: 0,
		acknowledged: 0,
	});
	await assert.rejects(snapshot, /snapshot 1 timed out/);
	assert.equal(ready.listenerCount("message"), 0);
	assert.equal(silent.listenerCount("message"), 0);
});
