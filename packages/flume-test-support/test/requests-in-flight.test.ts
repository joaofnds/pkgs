import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock } from "@joaofnds/flume/testing";

import { ConditionUnmetError } from "../src/condition-unmet-error";
import { rejectionOf } from "../src/rejection-of";
import { untilInFlight } from "../src/requests-in-flight";
import { runOnClock } from "../src/run-on-clock";
import { anError } from "./an-error";

describe(untilInFlight, () => {
	let clock: FakeClock;

	beforeEach(() => {
		clock = new FakeClock();
	});

	it("resolves once three emits and three acknowledgements wait on an answer", async () => {
		const startMs = clock.monotonicNow();
		const requests = { emits: 3, acknowledgements: 0 };
		let resolvedAfterMs = 0;
		clock.after(1_000, () => {
			requests.acknowledgements = 3;
		});

		await runOnClock(
			clock,
			untilInFlight(requests, clock).then(() => {
				resolvedAfterMs = clock.monotonicNow() - startMs;
			}),
		);

		expect(resolvedAfterMs).toBe(1_000);
	});

	describe.each([
		["emits", { emits: 2, acknowledgements: 3 }],
		["acknowledgements", { emits: 3, acknowledgements: 2 }],
	])("when only two %s ever wait on an answer", (_kind, requests) => {
		it("rejects naming the wait", async () => {
			const failure = await rejectionOf(
				runOnClock(clock, untilInFlight(requests, clock)),
			);

			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition: "emits and acknowledgements wait on the broker's answer",
				}),
			);
		});
	});
});
