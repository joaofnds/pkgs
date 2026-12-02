import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { offerStalls, waitUntil } from "./workload-pacing";

describe("offerStalls", () => {
	test("ranks the gaps between offers by wall time and keeps the longest", () => {
		const marks = [0, 1, 4, 6].map((at) => ({ at, cpuMs: 0 }));

		const stalls = offerStalls({ marks, gcPauses: [], limit: 2 });

		assert.deepEqual(
			stalls.longest.map((gap) => [gap.offer, gap.wallMs]),
			[
				[2, 3],
				[3, 2],
			],
		);
	});

	test("reports each gap's thread CPU, run-queue wait and GC pause time", () => {
		const marks = [
			{ at: 0, cpuMs: 10, runQueueMs: 100 },
			{ at: 2.5, cpuMs: 11, runQueueMs: 100.5 },
			{ at: 20, cpuMs: 12, runQueueMs: 115 },
			{ at: 23.5, cpuMs: 14.5, runQueueMs: 115.5 },
		];
		const gcPauses = [{ at: 21, ms: 1 }];

		const stalls = offerStalls({ marks, gcPauses, limit: 2 });

		assert.deepEqual(stalls, {
			wallMs: 23.5,
			cpuMs: 4.5,
			runQueueMs: 15.5,
			gcMs: 1,
			longest: [
				{ offer: 2, wallMs: 17.5, cpuMs: 1, runQueueMs: 14.5, gcMs: 0 },
				{ offer: 3, wallMs: 3.5, cpuMs: 2.5, runQueueMs: 0.5, gcMs: 1 },
			],
		});
	});

	test("counts only the part of a GC pause that falls inside each gap", () => {
		const marks = [0, 10, 21].map((at) => ({ at, cpuMs: 0 }));
		const gcPauses = [
			{ at: -1, ms: 2 },
			{ at: 8, ms: 4 },
		];

		const stalls = offerStalls({ marks, gcPauses, limit: 2 });

		assert.deepEqual(
			[stalls.gcMs, ...stalls.longest.map((gap) => gap.gcMs)],
			[5, 2, 3],
		);
	});

	test("omits run-queue wait where the platform does not report it", () => {
		const marks = [
			{ at: 0, cpuMs: 1 },
			{ at: 5, cpuMs: 2 },
		];

		const stalls = offerStalls({ marks, gcPauses: [], limit: 1 });

		assert.deepEqual(stalls, {
			wallMs: 5,
			cpuMs: 1,
			gcMs: 0,
			longest: [{ offer: 1, wallMs: 5, cpuMs: 1, gcMs: 0 }],
		});
	});

	test("omits GC pause time where the runtime does not report GC", () => {
		const marks = [
			{ at: 0, cpuMs: 1 },
			{ at: 5, cpuMs: 2 },
		];

		const stalls = offerStalls({ marks, limit: 1 });

		assert.deepEqual(stalls, {
			wallMs: 5,
			cpuMs: 1,
			longest: [{ offer: 1, wallMs: 5, cpuMs: 1 }],
		});
	});
});

describe("waitUntil", () => {
	test("returns only once the clock reaches the due time when timers wake early", async () => {
		let now = 0;
		const requested: number[] = [];

		await waitUntil(
			2.5,
			() => now,
			async (ms) => {
				requested.push(ms);
				now += Math.max(ms - 1.5, 0.5);
			},
		);

		assert.ok(now >= 2.5);
		assert.deepEqual(requested, [2.5, 1.5, 1, 0.5]);
	});

	test("does not wait for a time already passed", async () => {
		let sleeps = 0;

		await waitUntil(
			2.5,
			() => 3,
			async () => {
				sleeps++;
			},
		);

		assert.equal(sleeps, 0);
	});
});
