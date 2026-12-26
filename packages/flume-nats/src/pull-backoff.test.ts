import { beforeEach, describe, expect, it } from "bun:test";

import { FakeRandom } from "@joaofnds/flume/testing";

import { PullBackoff } from "./pull-backoff";

const FIRST_DELAY_MS = 125;

describe(PullBackoff, () => {
	let terms: { leaseMs: number };
	let backoff: PullBackoff;

	beforeEach(() => {
		terms = { leaseMs: 30_000 };
		backoff = new PullBackoff(new FakeRandom(0.5), terms);
	});

	it("doubles the delay with each failure in a row", () => {
		const delays = Array.from({ length: 3 }, () => backoff.failed());

		expect(delays).toEqual([
			FIRST_DELAY_MS,
			2 * FIRST_DELAY_MS,
			4 * FIRST_DELAY_MS,
		]);
	});

	it("waits the first delay again after an answer", () => {
		backoff.failed();
		backoff.failed();

		backoff.succeeded();

		expect(backoff.failed()).toBe(FIRST_DELAY_MS);
	});

	it("waits no longer than the lease, since the server removes a broadcast position left unpulled for three", () => {
		terms.leaseMs = 3_000;

		const delays = Array.from({ length: 7 }, () => backoff.failed());

		expect(delays.at(-1)).toBe(3_000);
	});
});
