import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "../../testing/fake-clock";
import { FakeRandom } from "../../testing/fake-random";
import { RetryDelayPolicy } from "./retry-delay-policy";

describe(RetryDelayPolicy, () => {
	describe("under a JavaScript host", () => {
		const lowestJitter = 0;
		let reported;
		let policy;

		beforeEach(() => {
			reported = [];
			policy = new RetryDelayPolicy(
				new FakeClock(),
				new FakeRandom(lowestJitter),
				{ initialMs: 100 },
				{
					backoff: () => Promise.reject(new Error("unexpected promise")),
					onBackoffFallback: (reason) => reported.push(reason),
				},
			);
		});

		it("falls back to the curve when a hook returns a promise", () => {
			expect(policy.delay("jobs", 1)).toBe(50);
		});

		it("reports a hook that returns a promise", () => {
			policy.delay("jobs", 1);

			expect(reported).toEqual(["async-result"]);
		});
	});
});
