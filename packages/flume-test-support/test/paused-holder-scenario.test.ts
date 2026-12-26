import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { ConditionUnmetError } from "../src/condition-unmet-error";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { pausedHolderScenario } from "../src/paused-holder-scenario";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { anError } from "./an-error";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { serverPausedHolderControls } from "./server-paused-holder-controls";
import { SettledRepeat } from "./settled-repeat";

describe(pausedHolderScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the delivery taken by the other instance, the paused one fenced, and its acknowledgement once its handler succeeds", async () => {
		const evidence = await runOnClock(
			clock,
			pausedHolderScenario(serverPausedHolderControls(server, clock)),
		);

		expect(evidence).toEqual({
			held: { deliveries: 2, effects: 1, parking: 0 },
			extensionsOnceFenced: ["fenced"],
			acknowledgements: 1,
			handBacks: 0,
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it("fails the run, since deliveries stay pending", async () => {
			const controls = serverPausedHolderControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controls,
						broker: (role) =>
							droppingAcknowledgements(controls.broker(role), () => true),
					}),
				),
			);

			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition: "the broker holds no delivery pending",
				}),
			);
		});
	});

	describe("when the event the other instance settled comes again as the paused one resumes", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverPausedHolderControls(server, clock);
			const settled = new SettledRepeat(server);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controls,
						broker: (role) =>
							settled.watching(controls.broker(role), "receipt"),
						resume: async () => {
							await controls.resume();
							await settled.repeat();
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the pause takes effect and then fails", () => {
		it("resumes the instance once and fails the run with the pause's failure", async () => {
			const controls = serverPausedHolderControls(server, clock);
			const failure = new Error("the pause went unanswered");
			let resumes = 0;

			const rejection = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controls,
						pause: async () => {
							await controls.pause();
							throw failure;
						},
						resume: async () => {
							resumes += 1;
							await controls.resume();
						},
					}),
				),
			);

			expect([rejection, resumes]).toEqual([failure, 1]);
		});
	});

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const controls = serverPausedHolderControls(server, clock);
			let pauses = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controls,
						settleWithinMs: controls.leaseMs,
						pause: async () => {
							pauses += 1;
						},
					}),
				),
			);

			expect([refusal, pauses]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
