import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { offerStalls } from "./workload-pacing";

describe("offerStalls", () => {
	test("splits each gap between offers into thread CPU, run-queue wait and GC pauses", () => {
		const marks = [
			{ at: 0, cpuMs: 10, runQueueMs: 100 },
			{ at: 2.5, cpuMs: 10.5, runQueueMs: 100.25 },
			{ at: 20, cpuMs: 11, runQueueMs: 115 },
			{ at: 23.5, cpuMs: 15, runQueueMs: 115 },
		];
		const gcPauses = [{ at: 21, ms: 1.5 }];

		const stalls = offerStalls(marks, gcPauses, 2);

		assert.deepEqual(stalls, {
			wallMs: 23.5,
			cpuMs: 5,
			runQueueMs: 15,
			gcMs: 1.5,
			longest: [
				{ offer: 2, wallMs: 17.5, cpuMs: 0.5, runQueueMs: 14.75, gcMs: 0 },
				{ offer: 3, wallMs: 3.5, cpuMs: 4, runQueueMs: 0, gcMs: 1.5 },
			],
		});
	});

	test("omits run-queue wait where the platform does not report it", () => {
		const marks = [
			{ at: 0, cpuMs: 1 },
			{ at: 5, cpuMs: 2 },
		];

		const stalls = offerStalls(marks, [], 1);

		assert.deepEqual(stalls, {
			wallMs: 5,
			cpuMs: 1,
			gcMs: 0,
			longest: [{ offer: 1, wallMs: 5, cpuMs: 1, gcMs: 0 }],
		});
	});
});
