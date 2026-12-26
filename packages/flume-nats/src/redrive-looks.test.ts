import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { PullBackoff } from "./pull-backoff";
import { RedriveLooks } from "./redrive-looks";

const FIRST_DELAY_MS = 125;

describe(RedriveLooks, () => {
	let clock: FakeClock;
	let looks: RedriveLooks;

	beforeEach(() => {
		clock = new FakeClock();
		looks = new RedriveLooks(
			clock,
			new PullBackoff(new FakeRandom(0.5), { leaseMs: 30_000 }),
		);
	});

	it("is due before its first look", () => {
		expect(looks.due).toBe(true);
	});

	it("is due again at once after a look that delivered", () => {
		looks.ended("delivered");

		expect(looks.due).toBe(true);
	});

	it.each([
		{ end: "empty" as const, restMs: 1_000 },
		{ end: "failed" as const, restMs: FIRST_DELAY_MS },
	])("rests for $restMs ms after a look that ended $end", ({ end, restMs }) => {
		looks.ended(end);

		clock.advance(restMs - 1);
		const justBefore = looks.due;
		clock.advance(1);

		expect([justBefore, looks.due]).toEqual([false, true]);
	});

	it("rests for the first delay again after a look that was answered", () => {
		looks.ended("failed");
		looks.ended("empty");
		looks.ended("failed");

		clock.advance(FIRST_DELAY_MS);

		expect(looks.due).toBe(true);
	});
});
