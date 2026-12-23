import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { LASTING_MS, RedialDelay } from "./redial-delay";

describe(RedialDelay, () => {
	const middleJitter = 0.5;
	let clock: FakeClock;
	let delay: RedialDelay;

	beforeEach(() => {
		clock = new FakeClock();
		delay = new RedialDelay(clock, new FakeRandom(middleJitter));
	});

	function lostAfter(ms: number): number {
		delay.opened();
		clock.advance(ms);

		return delay.afterLoss();
	}

	it("is nothing after the first connection lost", () => {
		expect(lostAfter(0)).toBe(0);
	});

	it("grows with each connection in a row that did not last", () => {
		const delays = [1, 2, 3, 4].map(() => lostAfter(LASTING_MS - 1));

		expect(delays).toEqual([0, 125, 250, 500]);
	});

	it("is nothing again after a connection that lasted", () => {
		lostAfter(0);
		lostAfter(0);

		expect([lostAfter(LASTING_MS), lostAfter(0)]).toEqual([0, 125]);
	});
});
