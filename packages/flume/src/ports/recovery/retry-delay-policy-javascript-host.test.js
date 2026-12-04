import { beforeEach, describe, expect, it } from "bun:test";
import { RetryDelaySettings } from "../../domain/delivery-settings";
import { FakeClock } from "../../testing/fake-clock";
import { FakeRandom } from "../../testing/fake-random";
import { RetryDelayPolicy } from "./retry-delay-policy";

describe(RetryDelayPolicy, () => {
	describe("under a JavaScript host", () => {
		const lowestJitter = 0;
		let reported;
		let policy;
		const report = (reason) => reported.push(reason);

		beforeEach(() => {
			reported = [];
			policy = new RetryDelayPolicy(
				new FakeClock(),
				new FakeRandom(lowestJitter),
				new RetryDelaySettings({ initialMs: 100 }),
				() => Promise.reject(new Error("unexpected promise")),
			);
		});

		it("falls back to the curve when a hook returns a promise", () => {
			expect(policy.delay("jobs", 1)).toBe(50);
		});

		it("reports a hook that returns a promise", () => {
			policy.delay("jobs", 1, undefined, report);

			expect(reported).toEqual(["async-result"]);
		});
	});
});
