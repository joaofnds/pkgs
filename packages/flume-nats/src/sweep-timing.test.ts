import { describe, expect, it } from "bun:test";
import { finishedRecently, intentMayStillRun } from "./sweep-timing";

const NOW_MS = 10_000;
const PERIOD_MS = 1_000;

describe(intentMayStillRun, () => {
	it.each([
		["just now", NOW_MS, true],
		["exactly two periods ago", NOW_MS - 2 * PERIOD_MS, true],
		["just over two periods ago", NOW_MS - 2 * PERIOD_MS - 1, false],
		["long ago", 0, false],
	])("judges an intent written %s", (_, writtenAtMs, mayStillRun) => {
		expect(
			intentMayStillRun(writtenAtMs, { nowMs: NOW_MS, periodMs: PERIOD_MS }),
		).toBe(mayStillRun);
	});

	it.each([
		["at the same moment", NOW_MS, true],
		["a moment earlier", NOW_MS - 1, false],
	])(
		"judges an intent written %s under a period of zero",
		(_, writtenAtMs, mayStillRun) => {
			expect(
				intentMayStillRun(writtenAtMs, { nowMs: NOW_MS, periodMs: 0 }),
			).toBe(mayStillRun);
		},
	);
});

describe(finishedRecently, () => {
	it.each([
		["just now", NOW_MS, true],
		["just under 80% of a period ago", NOW_MS - 0.8 * PERIOD_MS + 1, true],
		["exactly 80% of a period ago", NOW_MS - 0.8 * PERIOD_MS, false],
		["long ago", 0, false],
	])("judges a sweep that finished %s", (_, sweptAtMs, recent) => {
		expect(
			finishedRecently(sweptAtMs, { nowMs: NOW_MS, periodMs: PERIOD_MS }),
		).toBe(recent);
	});
});
