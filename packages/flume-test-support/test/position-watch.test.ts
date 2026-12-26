import { beforeEach, describe, expect, it } from "bun:test";

import { Topic, TopologyReadRefusedError } from "@joaofnds/flume";
import { InstancePosition, SubscriptionAddress } from "@joaofnds/flume/adapter";
import { FakeClock } from "@joaofnds/flume/testing";

import { PositionWatch } from "../src/position-watch";
import { rejectionOf } from "../src/rejection-of";
import { observationOf } from "./observation-of";

const THRESHOLD_MS = 15_000;

describe(PositionWatch, () => {
	const position: InstancePosition = {
		subscription: new SubscriptionAddress({
			topic: new Topic("orders"),
			namespace: "ns",
			name: "cache",
		}),
		instanceId: "claimant",
	};
	let clock: FakeClock;
	let watch: PositionWatch;

	beforeEach(() => {
		clock = new FakeClock();
		watch = new PositionWatch({ position, thresholdMs: THRESHOLD_MS, clock });
	});

	it("returns the observation it takes", async () => {
		const observation = observationOf([position]);

		expect(await watch.observe(async () => observation)).toBe(observation);
	});

	it("is judged once an observation follows two a threshold apart", async () => {
		await watch.observe(async () => observationOf([position]));
		clock.advance(THRESHOLD_MS);
		await watch.observe(async () => observationOf([position]));

		await watch.observe(async () => observationOf([]));

		expect(watch.judged).toBe(true);
	});

	it("is not judged while the deletion the later observation led to may still run", async () => {
		await watch.observe(async () => observationOf([position]));
		clock.advance(THRESHOLD_MS);

		await watch.observe(async () => observationOf([position]));

		expect(watch.judged).toBe(false);
	});

	it.each([
		["another instance's position", { ...position, instanceId: "holder" }],
		[
			"the instance's position of another subscription",
			{
				...position,
				subscription: new SubscriptionAddress({
					topic: new Topic("orders"),
					namespace: "ns",
					name: "search",
				}),
			},
		],
	])("is not judged by observations of %s", async (_name, other) => {
		await watch.observe(async () => observationOf([other]));
		clock.advance(THRESHOLD_MS);
		await watch.observe(async () => observationOf([other]));

		await watch.observe(async () => observationOf([other]));

		expect(watch.judged).toBe(false);
	});

	describe("when the connection changed between the observations", () => {
		it("starts over", async () => {
			await watch.observe(async () => observationOf([position], "first"));
			clock.advance(THRESHOLD_MS);
			await watch.observe(async () => observationOf([position], "second"));

			await watch.observe(async () => observationOf([position], "second"));

			expect(watch.judged).toBe(false);
		});
	});

	describe("when an observation between them does not show the position", () => {
		it("starts over", async () => {
			await watch.observe(async () => observationOf([position]));
			await watch.observe(async () => observationOf([]));
			clock.advance(THRESHOLD_MS);
			await watch.observe(async () => observationOf([position]));

			await watch.observe(async () => observationOf([position]));

			expect(watch.judged).toBe(false);
		});
	});

	describe("when the later read fails", () => {
		it("rejects with the failure and counts no observation", async () => {
			const refused = new TopologyReadRefusedError("disconnected");
			await watch.observe(async () => observationOf([position]));
			clock.advance(THRESHOLD_MS);

			const failure = await rejectionOf(
				watch.observe(async () => {
					throw refused;
				}),
			);
			await watch.observe(async () => observationOf([]));

			expect([failure, watch.judged]).toEqual([refused, false]);
		});
	});

	describe("when its observations are less than a threshold apart", () => {
		it("is not judged", async () => {
			await watch.observe(async () => observationOf([position]));
			clock.advance(THRESHOLD_MS - 1);
			await watch.observe(async () => observationOf([position]));

			await watch.observe(async () => observationOf([position]));

			expect(watch.judged).toBe(false);
		});
	});
});
