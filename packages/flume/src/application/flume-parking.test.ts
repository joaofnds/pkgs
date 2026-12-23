import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeadLetter } from "../domain/dead-letter";
import { MAX_PARKING_FRAME_BYTES } from "../domain/frame-limits";
import {
	DeadlineExceededError,
	DeliveryMode,
	Flume,
	FlumeStoppedError,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	ParkingRejectedError,
	ParkingRejectedReason,
	PermanentFailure,
	RetryPolicy,
	TruncatedDeadLetterError,
} from "../index";
import { DecliningUntilFixed } from "../test-support/declining-until-fixed";
import { Deployment } from "../test-support/deployment";
import { FailingHandler } from "../test-support/failing-handler";
import { ordersSubscription } from "../test-support/orders-subscription";
import { parkedPositions } from "../test-support/parked-positions";
import { parkedSummary } from "../test-support/parked-summary";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { subscriptionAddress } from "../test-support/subscription-address";
import { topicAddress } from "../test-support/topic-address";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";

const PARKING_REFUSALS: [
	string,
	(server: FakeServer) => unknown,
	ParkingRejectedReason,
][] = [
	[
		"the subscription is retired",
		(server) => retireSubscription(server, "charge"),
		"retired",
	],
	[
		"the topic is retired",
		(server) => retireTopic(server, "orders"),
		"retired",
	],
	[
		"the subscription is broadcast",
		(server) =>
			rewrittenEntry(server, subscriptionAddress("charge"), {
				settings: { delivery: DeliveryMode.Broadcast },
			}),
		"broadcast",
	],
	[
		"the subscription's entry holds an unsupported version",
		(server) =>
			rewrittenEntry(server, subscriptionAddress("charge"), { version: 99 }),
		"unsupported-record-version",
	],
	[
		"the topic's entry is invalid",
		(server) =>
			rewrittenEntry(server, topicAddress("orders"), {
				settings: { maxAgeMs: -1 },
			}),
		"invalid-record",
	],
];

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	const lowestFirstRetryDelayMs = 500;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock(startedAt);
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("parked", () => {
		const declines = new FailingHandler(
			new PermanentFailure("the card is declined"),
		);

		beforeEach(async () => {
			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, declines);
			flume.on({ topic: "orders", subscription: "refund" }, declines);
			await flume.start();

			await flume.emit("orders", "first", { id: "first" });
			await flume.emit("orders", "second", { id: "second" });
			await flume.emit("orders", "third", { id: "third" });
			await broker.idle();
		});

		it("lists a subscription's parked messages oldest first, with why and when each was parked", async () => {
			const listed = await flume.parked(
				{ topic: "orders", subscription: "charge" },
				{ limit: 100 },
			);

			expect(parkedSummary(listed)).toEqual([
				["first", "permanent-failure", 1, startedAt],
				["second", "permanent-failure", 1, startedAt],
				["third", "permanent-failure", 1, startedAt],
			]);
		});

		it("lists each original as the broker delivered it", async () => {
			const listed = await flume.parked(
				{ topic: "orders", subscription: "charge" },
				{ limit: 1 },
			);

			expect(
				listed.map((message) => message.kind === "dead-letter" && message.body),
			).toEqual([broker.deliveries[0].body]);
		});

		it("lists at most its limit, and starts after the position it is given", async () => {
			const first = await flume.parked(
				{ topic: "orders", subscription: "charge" },
				{ limit: 2 },
			);
			const rest = await flume.parked(
				{ topic: "orders", subscription: "charge" },
				{
					limit: 2,
					after: first[1].position,
				},
			);

			expect([parkedSummary(first), parkedSummary(rest)]).toEqual([
				[
					["first", "permanent-failure", 1, startedAt],
					["second", "permanent-failure", 1, startedAt],
				],
				[["third", "permanent-failure", 1, startedAt]],
			]);
		});

		describe("when a parked record does not decode", () => {
			it("lists it with the error that stopped its decoding", async () => {
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new Uint8Array([4]),
				);
				const listed = await flume.parked(
					{ topic: "orders", subscription: "charge" },
					{ limit: 100 },
				);

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: new TruncatedDeadLetterError(1),
				});
			});

			it("lists one past the parking frame limit with the frame's size", async () => {
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);
				const listed = await flume.parked(
					{ topic: "orders", subscription: "charge" },
					{ limit: 100 },
				);

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: new FrameTooLargeError({
						size: MAX_PARKING_FRAME_BYTES + 1,
						maximum: MAX_PARKING_FRAME_BYTES,
					}),
				});
			});
		});

		describe("when the subscription's entries leave nothing to list", () => {
			it.each(PARKING_REFUSALS)(
				"refuses when %s",
				async (_, change, reason) => {
					change(server);

					expect(
						await rejectionOf(
							flume.parked(
								{ topic: "orders", subscription: "charge" },
								{ limit: 100 },
							),
						),
					).toEqual(
						expect.objectContaining({
							constructor: ParkingRejectedError,
							reason,
						}),
					);
				},
			);

			it("refuses a subscription the record does not hold", async () => {
				expect(
					await rejectionOf(
						flume.parked(
							{ topic: "orders", subscription: "unknown" },
							{ limit: 100 },
						),
					),
				).toEqual(
					expect.objectContaining({
						constructor: ParkingRejectedError,
						reason: "not-declared",
					}),
				);
			});
		});

		describe("when the broker does not answer before its deadline", () => {
			it("rejects with DeadlineExceededError naming the listing", async () => {
				broker.holdParking();
				const listing = flume.parked(
					{ topic: "orders", subscription: "charge" },
					{
						limit: 1,
						deadlineMs: 1_000,
					},
				);

				clock.advance(1_000);

				expect(await rejectionOf(listing)).toEqual(
					new DeadlineExceededError({ operation: "parked", deadlineMs: 1_000 }),
				);
			});
		});

		describe("when the instance has stopped", () => {
			it("rejects with FlumeStoppedError", async () => {
				await flume.stop();

				expect(
					await rejectionOf(
						flume.parked(
							{ topic: "orders", subscription: "charge" },
							{ limit: 1 },
						),
					),
				).toBeInstanceOf(FlumeStoppedError);
			});
		});

		describe("when its limit is outside 1 to 100", () => {
			it.each([0, 101, 1.5])("refuses %p", async (limit) => {
				expect(
					await rejectionOf(
						flume.parked(
							{ topic: "orders", subscription: "charge" },
							{ limit },
						),
					),
				).toEqual(
					new InvalidFlumeConfigurationError({
						field: "parked.limit",
						requirement: "an integer from 1 through 100",
					}),
				);
			});
		});
	});

	describe("redrive", () => {
		let charge: DecliningUntilFixed;
		let refund: DecliningUntilFixed;

		beforeEach(async () => {
			charge = new DecliningUntilFixed();
			refund = new DecliningUntilFixed();

			const twice = { retry: new RetryPolicy({ maxAttempts: 2 }) };

			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, charge, twice);
			flume.on({ topic: "orders", subscription: "refund" }, refund, twice);
			await flume.start();

			await flume.emit("orders", "first", { id: "first" });
			await flume.emit("orders", "second", { id: "second" });
			await flume.emit("orders", "third", { id: "third" });
			await broker.idle();
			clock.advance(lowestFirstRetryDelayMs);
			await broker.idle();
			charge.fixed = true;
			refund.fixed = true;
		});

		it("sends the oldest parked messages back to the subscription as first attempts, up to its limit", async () => {
			const redriven = await flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 2 },
			);
			await broker.idle();

			expect([redriven, charge.runs.slice(6)]).toEqual([
				{ moved: 2, skipped: [] },
				[
					["first", 1],
					["second", 1],
				],
			]);
		});

		it("leaves parked only the messages past its limit", async () => {
			await flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 2 },
			);

			const parked = await flume.parked(
				{ topic: "orders", subscription: "charge" },
				{ limit: 100 },
			);

			expect(
				parked.map(
					(message) =>
						message.kind === "dead-letter" && [
							message.eventId?.value,
							message.deliveryCount,
						],
				),
			).toEqual([["third", 2]]);
		});

		it("moves each parked message once across redrives", async () => {
			await flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 2 },
			);

			const rest = await flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 100 },
			);
			await broker.idle();

			expect([rest, charge.runs.slice(6).map(([id]) => id)]).toEqual([
				{ moved: 1, skipped: [] },
				["first", "second", "third"],
			]);
		});

		it("sends nothing to a sibling subscription", async () => {
			await flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 100 },
			);
			await broker.idle();

			expect(refund.runs.length).toBe(6);
		});

		describe("when a parked record does not decode", () => {
			it("leaves one past the parking frame limit parked and lists it as skipped", async () => {
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);

				const redriven = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{
						limit: 100,
					},
				);

				expect([
					redriven.skipped,
					await parkedPositions(flume, "charge"),
				]).toEqual([
					[
						{
							kind: "undecodable",
							position: expect.any(String),
							error: new FrameTooLargeError({
								size: MAX_PARKING_FRAME_BYTES + 1,
								maximum: MAX_PARKING_FRAME_BYTES,
							}),
						},
					],
					redriven.skipped.map((message) => message.position),
				]);
			});

			it("leaves it parked and lists it as skipped", async () => {
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new Uint8Array([4]),
				);

				const redriven = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{
						limit: 100,
					},
				);

				expect([redriven, await parkedPositions(flume, "charge")]).toEqual([
					{
						moved: 3,
						skipped: [
							{
								kind: "undecodable",
								position: expect.any(String),
								error: new TruncatedDeadLetterError(1),
							},
						],
					},
					redriven.skipped.map((message) => message.position),
				]);
			});
		});

		describe("when a message was parked as an invalid envelope", () => {
			it("leaves it parked and lists it as skipped", async () => {
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new DeadLetter({
						body: Uint8Array.of(1),
						details: {
							source: { cause: "invalid-envelope", brokerId: "7" },
							destination: ordersSubscription("charge").parkingAddress(),
							deliveryCount: 1,
							parkedAt: startedAt,
						},
					}).toBytes(),
				);

				const redriven = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{
						limit: 100,
					},
				);

				expect([
					redriven.moved,
					redriven.skipped.map(
						(message) => message.kind === "dead-letter" && message.cause,
					),
					await parkedPositions(flume, "charge"),
				]).toEqual([
					3,
					["invalid-envelope"],
					redriven.skipped.map((message) => message.position),
				]);
			});
		});

		describe("when messages that cannot run again head the parking", () => {
			beforeEach(async () => {
				await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{ limit: 100 },
				);
				const runnable = new DeadLetter({
					body: broker.published[0].body,
					details: {
						source: { cause: "exhausted" },
						destination: ordersSubscription("charge").parkingAddress(),
						deliveryCount: 2,
						parkedAt: startedAt,
					},
				}).toBytes();
				server.record(
					ordersSubscription("charge").parkingAddress(),
					new Uint8Array([4]),
				);
				server.record(ordersSubscription("charge").parkingAddress(), runnable);
				server.record(ordersSubscription("charge").parkingAddress(), runnable);
				server.record(ordersSubscription("charge").parkingAddress(), runnable);
			});

			it("looks at no more messages than its limit, those it skips included", async () => {
				const redriven = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{ limit: 2 },
				);

				expect([
					redriven.moved,
					redriven.skipped.map((message) => message.kind),
					(await parkedPositions(flume, "charge")).length,
				]).toEqual([1, ["undecodable"], 3]);
			});

			it("moves the messages behind them when it starts after the last one it skipped", async () => {
				const first = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{ limit: 1 },
				);

				const next = await flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{ limit: 100, after: first.skipped[0].position },
				);

				expect([first.moved, next]).toEqual([0, { moved: 3, skipped: [] }]);
			});
		});

		describe("when the subscription's entries leave nothing to redrive", () => {
			it.each(PARKING_REFUSALS)(
				"refuses when %s, and moves nothing",
				async (_, change, reason) => {
					change(server);

					const refusal = await rejectionOf(
						flume.redrive(
							{ topic: "orders", subscription: "charge" },
							{ limit: 100 },
						),
					);

					expect([
						refusal,
						server.parkedEntries(ordersSubscription("charge"), { limit: 100 })
							.length,
					]).toEqual([
						expect.objectContaining({
							constructor: ParkingRejectedError,
							reason,
						}),
						3,
					]);
				},
			);

			it("refuses a subscription the record does not hold", async () => {
				const refusal = await rejectionOf(
					flume.redrive(
						{ topic: "orders", subscription: "unknown" },
						{ limit: 100 },
					),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: ParkingRejectedError,
						reason: "not-declared",
					}),
				);
			});
		});

		describe("when the broker does not answer before its deadline", () => {
			it("rejects with DeadlineExceededError naming the redrive", async () => {
				broker.holdParking();
				const redrive = flume.redrive(
					{ topic: "orders", subscription: "charge" },
					{
						limit: 1,
						deadlineMs: 1_000,
					},
				);

				clock.advance(1_000);

				expect(await rejectionOf(redrive)).toEqual(
					new DeadlineExceededError({
						operation: "redrive",
						deadlineMs: 1_000,
					}),
				);
			});
		});

		describe("when its limit is outside 1 to 100", () => {
			it.each([0, 101, 1.5])("refuses %p", async (limit) => {
				expect(
					await rejectionOf(
						flume.redrive(
							{ topic: "orders", subscription: "charge" },
							{ limit },
						),
					),
				).toEqual(
					new InvalidFlumeConfigurationError({
						field: "redrive.limit",
						requirement: "an integer from 1 through 100",
					}),
				);
			});
		});
	});
});
