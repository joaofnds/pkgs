import { describe, expect, it } from "bun:test";

import { finishedRecently, intentMayStillRun } from "./sweep-timing";

describe(intentMayStillRun, () => {
	it.each([
		{ written: "just now", writtenAtMs: 10_000 },
		{ written: "exactly two periods ago", writtenAtMs: 8_000 },
	])("holds for an intent written $written", ({ writtenAtMs }) => {
		expect(
			intentMayStillRun(writtenAtMs, { nowMs: 10_000, periodMs: 1_000 }),
		).toBe(true);
	});

	it.each([
		{ written: "just over two periods ago", writtenAtMs: 7_999 },
		{ written: "long ago", writtenAtMs: 0 },
	])("does not hold for an intent written $written", ({ writtenAtMs }) => {
		expect(
			intentMayStillRun(writtenAtMs, { nowMs: 10_000, periodMs: 1_000 }),
		).toBe(false);
	});

	describe("when the period is zero", () => {
		it("holds for an intent written at the same moment", () => {
			expect(intentMayStillRun(10_000, { nowMs: 10_000, periodMs: 0 })).toBe(
				true,
			);
		});

		it("does not hold for an intent written a moment earlier", () => {
			expect(intentMayStillRun(9_999, { nowMs: 10_000, periodMs: 0 })).toBe(
				false,
			);
		});
	});
});

describe(finishedRecently, () => {
	it.each([
		{ finished: "just now", sweptAtMs: 10_000 },
		{ finished: "just under 80% of a period ago", sweptAtMs: 9_201 },
	])("holds for a sweep that finished $finished", ({ sweptAtMs }) => {
		expect(
			finishedRecently(sweptAtMs, { nowMs: 10_000, periodMs: 1_000 }),
		).toBe(true);
	});

	it.each([
		{ finished: "exactly 80% of a period ago", sweptAtMs: 9_200 },
		{ finished: "long ago", sweptAtMs: 0 },
	])("does not hold for a sweep that finished $finished", ({ sweptAtMs }) => {
		expect(
			finishedRecently(sweptAtMs, { nowMs: 10_000, periodMs: 1_000 }),
		).toBe(false);
	});
});
