import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { PullBackoff } from "./pull-backoff";

const FIRST_DELAY_MS = 125;

describe(PullBackoff, () => {
	let clock: FakeClock;

	beforeEach(() => {
		clock = new FakeClock();
	});

	function backoffOf(leaseMs: number): PullBackoff {
		return new PullBackoff({
			clock,
			random: new FakeRandom(0.5),
			terms: { leaseMs },
		});
	}

	it("holds the next pull for the delay it gives a failed one, and none before it", () => {
		const backoff = backoffOf(30_000);
		const untouched = backoff.waiting;

		const delayMs = backoff.failed();
		clock.advance(FIRST_DELAY_MS - 1);
		const before = backoff.waiting;
		clock.advance(1);

		expect({ untouched, delayMs, before, after: backoff.waiting }).toEqual({
			untouched: false,
			delayMs: FIRST_DELAY_MS,
			before: true,
			after: false,
		});
	});

	it("doubles the delay with each failure and starts over after an answer", () => {
		const backoff = backoffOf(30_000);

		const delays = [backoff.failed(), backoff.failed()];
		backoff.succeeded();
		delays.push(backoff.failed());

		expect(delays).toEqual([
			FIRST_DELAY_MS,
			2 * FIRST_DELAY_MS,
			FIRST_DELAY_MS,
		]);
	});

	it("waits no longer than the lease, since the server removes a broadcast position left unpulled for three", () => {
		const backoff = backoffOf(3_000);

		const delays = Array.from({ length: 7 }, () => backoff.failed());

		expect(delays.at(-1)).toBe(3_000);
	});
});
