import { describe, expect, it } from "bun:test";
import { Topic } from "../domain/topic";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { SweepPermissions } from "./sweep-permissions";

class DeniedError extends Error {}

const orders = new Topic("orders");
const refunds = new Topic("refunds");

function permissions(): SweepPermissions {
	return new SweepPermissions((cause) => cause instanceof DeniedError);
}

function denied(): Promise<never> {
	return Promise.reject(new DeniedError("denied"));
}

describe("SweepPermissions", () => {
	it("runs a step and returns its result", async () => {
		const steps = permissions().steps(orders);

		const result = await steps.run("topic", async () => 3);

		expect({ result, refusal: steps.refusal() }).toEqual({
			result: 3,
			refusal: undefined,
		});
	});

	it("reports a step refused for permission once the sweep ends, with the server's error", async () => {
		const cause = new DeniedError("denied");
		const steps = permissions().steps(orders);

		await steps.run("topic", () => Promise.reject(cause));
		const ran = await steps.run("parking", async () => "parked");

		expect({ ran, refusal: steps.refusal() }).toEqual({
			ran: "parked",
			refusal: expect.objectContaining({
				constructor: SweepRefusedError,
				reason: "permission",
				cause,
			}),
		});
	});

	it("skips a refused step on later sweeps of its topic and reports it no more", async () => {
		const sweeps = permissions();
		const first = sweeps.steps(orders);
		await first.run("topic", denied);
		first.refusal();
		const runs: string[] = [];

		const later = sweeps.steps(orders);
		await later.run("topic", async () => runs.push("topic"));

		expect({ runs, refusal: later.refusal() }).toEqual({
			runs: [],
			refusal: undefined,
		});
	});

	it("runs that step on another topic", async () => {
		const sweeps = permissions();
		const first = sweeps.steps(orders);
		await first.run("topic", denied);
		first.refusal();
		const runs: string[] = [];

		await sweeps.steps(refunds).run("topic", async () => runs.push("topic"));

		expect(runs).toEqual(["topic"]);
	});

	it("reports every step one sweep found refused in one refusal", async () => {
		const steps = permissions().steps(orders);

		await steps.run("topic", denied);
		await steps.run("parking", denied);

		expect(steps.refusal()?.cause).toEqual(
			expect.objectContaining({
				constructor: AggregateError,
				errors: [expect.any(DeniedError), expect.any(DeniedError)],
			}),
		);
	});

	it("tells whether the instance lacks the rights for any step of the topic", async () => {
		const sweeps = permissions();
		const first = sweeps.steps(orders);
		const before = first.lacksRights;
		await first.run("topic", denied);
		const during = first.lacksRights;
		first.refusal();

		expect({
			before,
			during,
			later: sweeps.steps(orders).lacksRights,
			otherTopic: sweeps.steps(refunds).lacksRights,
		}).toEqual({ before: false, during: true, later: true, otherTopic: false });
	});

	it("tells whether a step is permitted, so a step that returns nothing can be told from a skipped one", async () => {
		const sweeps = permissions();
		const first = sweeps.steps(orders);
		await first.run("topic", async () => {});
		await first.run("parking", denied);
		const during = {
			topic: first.permitted("topic"),
			parking: first.permitted("parking"),
		};
		first.refusal();

		expect({
			during,
			later: sweeps.steps(orders).permitted("parking"),
		}).toEqual({ during: { topic: true, parking: false }, later: false });
	});

	describe("when a step fails for another reason", () => {
		it("rejects with the failure as it is", async () => {
			const failure = new Error("unreachable");
			const steps = permissions().steps(orders);

			const outcome = await steps
				.run("topic", () => Promise.reject(failure))
				.then(
					() => "ran",
					(error: unknown) => error,
				);

			expect(outcome).toBe(failure);
		});

		it("keeps the refusals that sweep found unrecorded, so the next sweep runs those steps again", async () => {
			const sweeps = permissions();
			const first = sweeps.steps(orders);
			await first.run("topic", denied);
			await first
				.run("parking", () => Promise.reject(new Error("unreachable")))
				.catch(() => {});
			const runs: string[] = [];

			await sweeps.steps(orders).run("topic", async () => runs.push("topic"));

			expect(runs).toEqual(["topic"]);
		});
	});
});
