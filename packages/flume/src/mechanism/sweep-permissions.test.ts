import { beforeEach, describe, expect, it } from "bun:test";

import { Topic } from "../domain/topic";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { DeniedError } from "../test-support/denied-error";
import { deniedStep } from "../test-support/denied-step";
import { rejectionOf } from "../test-support/rejection-of";
import { sweepPermissions } from "../test-support/sweep-permissions";
import { FakeClock } from "../testing/fake-clock";
import { SweepPermissions } from "./sweep-permissions";

const orders = new Topic("orders");
const refunds = new Topic("refunds");
const FIVE_MINUTES_MS = 300_000;

describe(SweepPermissions, () => {
	let clock: FakeClock;
	let permissions: SweepPermissions;

	beforeEach(() => {
		clock = new FakeClock();
		permissions = sweepPermissions(clock);
	});

	it("runs a step and returns its value", async () => {
		const outcome = await permissions.attempt(orders, (steps) =>
			steps.run("topic", async () => 3),
		);

		expect(outcome).toEqual({ status: "ran", value: 3 });
	});

	it("tells a sweep that nothing refused that it lacks no rights", async () => {
		const lacksRights = await permissions.attempt(
			orders,
			async (steps) => steps.lacksRights,
		);

		expect(lacksRights).toBe(false);
	});

	describe("when a step is refused for permission", () => {
		it("rejects with the server's error and the step's name", async () => {
			const cause = new DeniedError("denied");

			const refusal = await rejectionOf(
				permissions.attempt(orders, (steps) =>
					steps.run("topic", () => Promise.reject(cause)),
				),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					steps: ["topic"],
					cause,
				}),
			);
		});

		it("runs the steps after it", async () => {
			const runs: string[] = [];

			await rejectionOf(
				permissions.attempt(orders, async (steps) => {
					await steps.run("topic", deniedStep);
					await steps.run("parking", async () => runs.push("parking"));
				}),
			);

			expect(runs).toEqual(["parking"]);
		});

		it("answers that step as refused", async () => {
			const outcomes: unknown[] = [];

			await rejectionOf(
				permissions.attempt(orders, async (steps) => {
					outcomes.push(await steps.run("topic", deniedStep));
				}),
			);

			expect(outcomes).toEqual([{ status: "refused" }]);
		});

		it("tells the steps after it that the instance lacks rights", async () => {
			const lacking: boolean[] = [];

			await rejectionOf(
				permissions.attempt(orders, async (steps) => {
					await steps.run("topic", deniedStep);
					lacking.push(steps.lacksRights);
				}),
			);

			expect(lacking).toEqual([true]);
		});

		it("names every step one sweep found refused, with each error", async () => {
			const refusal = await rejectionOf(
				permissions.attempt(orders, async (steps) => {
					await steps.run("topic", deniedStep);
					await steps.run("parking", deniedStep);
				}),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					steps: ["topic", "parking"],
					cause: expect.objectContaining({
						constructor: AggregateError,
						errors: [expect.any(DeniedError), expect.any(DeniedError)],
					}),
				}),
			);
		});
	});

	describe("for the five minutes a refused step rests", () => {
		beforeEach(async () => {
			await rejectionOf(
				permissions.attempt(orders, (steps) => steps.run("topic", deniedStep)),
			);
			clock.advance(FIVE_MINUTES_MS - 1);
		});

		it("answers the step as refused without running it or reporting it again", async () => {
			const runs: string[] = [];

			const outcome = await permissions.attempt(orders, (steps) =>
				steps.run("topic", async () => runs.push("topic")),
			);

			expect({ outcome, runs }).toEqual({
				outcome: { status: "refused" },
				runs: [],
			});
		});

		it("tells the next sweep that the instance lacks rights and which step rests", async () => {
			const rights = await permissions.attempt(orders, async (steps) => ({
				lacksRights: steps.lacksRights,
				topic: steps.permitted("topic"),
				parking: steps.permitted("parking"),
			}));

			expect(rights).toEqual({
				lacksRights: true,
				topic: false,
				parking: true,
			});
		});

		it("runs that step on another topic", async () => {
			const outcome = await permissions.attempt(refunds, (steps) =>
				steps.run("topic", async () => "refunds"),
			);

			expect(outcome).toEqual({ status: "ran", value: "refunds" });
		});
	});

	describe("when a refused step has rested five minutes", () => {
		beforeEach(async () => {
			await rejectionOf(
				permissions.attempt(orders, (steps) => steps.run("topic", deniedStep)),
			);
			clock.advance(FIVE_MINUTES_MS);
		});

		it("runs it again", async () => {
			const outcome = await permissions.attempt(orders, (steps) =>
				steps.run("topic", async () => "swept"),
			);

			expect(outcome).toEqual({ status: "ran", value: "swept" });
		});

		it("reports no refusal it has reported already", async () => {
			const outcome = await permissions.attempt(orders, (steps) =>
				steps.run("topic", deniedStep),
			);

			expect(outcome).toEqual({ status: "refused" });
		});

		it("reports a refusal that comes after the step has run", async () => {
			await permissions.attempt(orders, (steps) =>
				steps.run("topic", async () => "swept"),
			);

			const refusal = await rejectionOf(
				permissions.attempt(orders, (steps) => steps.run("topic", deniedStep)),
			);

			expect(refusal).toBeInstanceOf(SweepRefusedError);
		});

		describe("when it is refused again", () => {
			it("rests it once more", async () => {
				await permissions.attempt(orders, (steps) =>
					steps.run("topic", deniedStep),
				);

				const permitted = await permissions.attempt(orders, async (steps) =>
					steps.permitted("topic"),
				);

				expect(permitted).toBe(false);
			});
		});
	});

	describe("when a step fails for another reason", () => {
		it("rejects with the failure as it is", async () => {
			const failure = new Error("unreachable");

			const outcome = await rejectionOf(
				permissions.attempt(orders, (steps) =>
					steps.run("topic", () => Promise.reject(failure)),
				),
			);

			expect(outcome).toBe(failure);
		});

		describe("after a step refused for permission", () => {
			const failure = new Error("unreachable");
			let refusal: unknown;

			beforeEach(async () => {
				refusal = await rejectionOf(
					permissions.attempt(orders, async (steps) => {
						await steps.run("topic", deniedStep);
						await steps.run("parking", () => Promise.reject(failure));
					}),
				);
			});

			it("rejects with the refused step and both errors", () => {
				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: SweepRefusedError,
						steps: ["topic"],
						cause: expect.objectContaining({
							errors: [expect.any(DeniedError), failure],
						}),
					}),
				);
			});

			it("rests the refused step", async () => {
				const permitted = await permissions.attempt(orders, async (steps) =>
					steps.permitted("topic"),
				);

				expect(permitted).toBe(false);
			});

			it("rejects the next sweep with the failure alone", async () => {
				const outcome = await rejectionOf(
					permissions.attempt(orders, async (steps) => {
						await steps.run("topic", deniedStep);
						await steps.run("parking", () => Promise.reject(failure));
					}),
				);

				expect(outcome).toBe(failure);
			});
		});
	});
});
