import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RetryPolicy, SubscriptionAddress } from "../adapter";
import { DeadLetter } from "../domain/dead-letter";
import { MAX_PARKING_FRAME_BYTES } from "../domain/frame-limits";
import {
	DeadlineExceededError,
	DeliveryMode,
	EventId,
	Flume,
	FlumeStoppedError,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	JsonDecodingError,
	ParkingRejectedError,
	ParkingRejectedReason,
	PermanentFailure,
	TopologyTarget,
	TruncatedDeadLetterError,
	UnsupportedDeadLetterVersionError,
} from "../index";
import { anError } from "../test-support/an-error";
import { DecliningUntilFixed } from "../test-support/declining-until-fixed";
import { DecodingCodec } from "../test-support/decoding-codec";
import { Deployment } from "../test-support/deployment";
import { envelopeBytes } from "../test-support/envelope-bytes";
import { jsonBytes } from "../test-support/json-bytes";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { parkedPositions } from "../test-support/parked-positions";
import { parkedSummary } from "../test-support/parked-summary";
import { parkingDetails } from "../test-support/parking-details";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { subscriptionAddress } from "../test-support/subscription-address";
import { topicAddress } from "../test-support/topic-address";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

const PARKING_REFUSALS: [
	string,
	(server: FakeServer) => unknown,
	ParkingRejectedReason,
	TopologyTarget,
][] = [
	[
		"the subscription is retired",
		(server) => retireSubscription(server, "charge"),
		"retired",
		{ topic: "orders", subscription: "charge" },
	],
	[
		"the topic is retired",
		(server) => retireTopic(server, "orders"),
		"retired",
		{ topic: "orders" },
	],
	[
		"the subscription is broadcast",
		(server) =>
			rewrittenEntry(server, subscriptionAddress("charge"), {
				settings: { delivery: DeliveryMode.Broadcast },
			}),
		"broadcast",
		{ topic: "orders", subscription: "charge" },
	],
	[
		"the subscription's entry holds an unsupported version",
		(server) =>
			rewrittenEntry(server, subscriptionAddress("charge"), { version: 99 }),
		"unsupported-record-version",
		{ topic: "orders", subscription: "charge" },
	],
	[
		"the topic's entry is invalid",
		(server) =>
			rewrittenEntry(server, topicAddress("orders"), {
				settings: { maxAgeMs: -1 },
			}),
		"invalid-record",
		{ topic: "orders" },
	],
];

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestFirstRetryDelayMs = 500;
	const target = { topic: "orders", subscription: "charge" };
	const charging = new SubscriptionAddress(ordersSubscription("charge"));
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("parked", () => {
		const declines = new RejectingHandler(
			new PermanentFailure("the card is declined"),
		);

		beforeEach(async () => {
			flume.topic("orders");
			flume.on(target, declines);
			flume.on({ topic: "orders", subscription: "refund" }, declines);
			await flume.start();

			await flume.emit("orders", "first", { id: "first" });
			await flume.emit("orders", "second", { id: "second" });
			await flume.emit("orders", "third", { id: "third" });
			await broker.idle();
		});

		it("lists a subscription's parked messages oldest first, each with its cause and time", async () => {
			const listed = await flume.parked(target, { limit: 100 });

			expect(parkedSummary(listed)).toEqual([
				["first", "permanent-failure", 1, startedAt],
				["second", "permanent-failure", 1, startedAt],
				["third", "permanent-failure", 1, startedAt],
			]);
		});

		it("names the namespace that emitted a parked event", async () => {
			const listed = await flume.parked(target, { limit: 1 });

			expect(listed).toEqual([
				expect.objectContaining({ eventId: "first", producer: "billing" }),
			]);
		});

		it("gives an event's payload, decoded and as its codec wrote it", async () => {
			const listed = await flume.parked(target, { limit: 1 });

			const body = jsonBytes("first");
			expect(listed).toEqual([
				expect.objectContaining({
					payload: "first",
					body,
					size: body.byteLength,
				}),
			]);
		});

		describe("when the codec refuses a payload", () => {
			it("lists the event with what the codec threw", async () => {
				const orderId = new EventId({ producer: "billing", value: "order-1" });
				const refused = new DeadLetter({
					body: envelopeBytes(orderId, Uint8Array.of(1, 2)),
					details: parkingDetails(charging),
				});
				server.state.recordParked(charging, refused.toBytes());

				const listed = await flume.parked(target, { limit: 100 });

				expect(listed.at(-1)).toEqual({
					kind: "dead-letter",
					position: expect.any(String),
					cause: "exhausted",
					deliveryCount: 2,
					parkedAt: new Date(42),
					eventId: "order-1",
					producer: "billing",
					size: 2,
					body: Uint8Array.of(1, 2),
					codecError: anError(JsonDecodingError),
				});
			});
		});

		it("lists at most its limit", async () => {
			const listed = await flume.parked(target, { limit: 2 });

			expect(parkedSummary(listed)).toEqual([
				["first", "permanent-failure", 1, startedAt],
				["second", "permanent-failure", 1, startedAt],
			]);
		});

		it("starts after the position it is given", async () => {
			const [, second] = await flume.parked(target, { limit: 2 });

			const rest = await flume.parked(target, {
				limit: 2,
				after: second.position,
			});

			expect(parkedSummary(rest)).toEqual([
				["third", "permanent-failure", 1, startedAt],
			]);
		});

		describe("when a message was too large to park whole", () => {
			it("lists the part kept, with the size of the whole", async () => {
				const kept = new DeadLetter({
					body: new Uint8Array(200_000),
					details: parkingDetails(charging, {
						source: {
							cause: "invalid-envelope",
							messageId: "7",
							size: 200_000,
						},
					}),
				});
				server.state.recordParked(ordersSubscription("charge"), kept.toBytes());

				const listed = await flume.parked(target, { limit: 100 });

				expect(listed.at(-1)).toEqual(
					expect.objectContaining({
						size: 200_000,
						body: kept.body,
					}),
				);
			});
		});

		describe("when a parked record does not decode", () => {
			it("lists it with the error that stopped its decoding", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array([4]),
				);

				const listed = await flume.parked(target, { limit: 100 });

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: anError(TruncatedDeadLetterError, { length: 1 }),
				});
			});

			it("lists one a newer version of flume parked with that version", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array([5, 0, 0]),
				);

				const listed = await flume.parked(target, { limit: 100 });

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: anError(UnsupportedDeadLetterVersionError, { version: 5 }),
				});
			});

			it("lists one past the parking frame limit with the frame's size", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);

				const listed = await flume.parked(target, { limit: 100 });

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: anError(FrameTooLargeError, {
						size: MAX_PARKING_FRAME_BYTES + 1,
						maximum: MAX_PARKING_FRAME_BYTES,
					}),
				});
			});
		});

		describe("when the subscription's entries leave nothing to list", () => {
			it("refuses a subscription the record does not hold", async () => {
				expect(
					await rejectionOf(
						flume.parked(
							{ topic: "orders", subscription: "unknown" },
							{ limit: 100 },
						),
					),
				).toEqual(
					anError(ParkingRejectedError, {
						reason: "not-declared",
						target: { topic: "orders", subscription: "unknown" },
					}),
				);
			});

			describe.each(PARKING_REFUSALS)(
				"when %s",
				(_, change, reason, atFault) => {
					it("refuses", async () => {
						change(server);

						expect(
							await rejectionOf(flume.parked(target, { limit: 100 })),
						).toEqual(
							anError(ParkingRejectedError, { reason, target: atFault }),
						);
					});
				},
			);
		});

		describe("when the broker does not answer before its deadline", () => {
			it("rejects with DeadlineExceededError naming the listing", async () => {
				broker.holdParkingCalls();
				const listing = rejectionOf(
					flume.parked(target, { limit: 1, deadlineMs: 1_000 }),
				);
				await nextTurn();

				clock.advance(1_000);

				expect(await listing).toEqual(
					anError(DeadlineExceededError, {
						operation: "parked",
						deadlineMs: 1_000,
					}),
				);
			});
		});

		describe("when the instance has stopped", () => {
			it("rejects with FlumeStoppedError", async () => {
				await flume.stop();

				expect(
					await rejectionOf(flume.parked(target, { limit: 1 })),
				).toBeInstanceOf(FlumeStoppedError);
			});
		});

		describe("when it starts after a position no listing returned", () => {
			it("refuses, naming the option", async () => {
				const refusal = await rejectionOf(
					flume.parked(target, { limit: 1, after: "next" }),
				);

				expect(refusal).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "parked.after" }),
				);
			});
		});

		describe("when its limit is outside 1 to 100", () => {
			it.each([0, 101, 1.5])("refuses %p", async (limit) => {
				expect(await rejectionOf(flume.parked(target, { limit }))).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "parked.limit" }),
				);
			});
		});

		describe("when its target has a field it does not know", () => {
			it("refuses, naming the field", async () => {
				const misspelled = { ...target, namespace: "billing" };

				expect(
					await rejectionOf(flume.parked(misspelled, { limit: 1 })),
				).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: "parked.target.namespace",
					}),
				);
			});
		});

		describe("when an option is not one it knows", () => {
			it("refuses, naming the option", async () => {
				const options = { limit: 1, before: "next" };

				expect(await rejectionOf(flume.parked(target, options))).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "parked.before" }),
				);
			});
		});
	});

	describe("redrive", () => {
		const runsBeforeRedrive = 6;
		let charge: DecliningUntilFixed;
		let refund: DecliningUntilFixed;

		beforeEach(async () => {
			charge = new DecliningUntilFixed();
			refund = new DecliningUntilFixed();

			const twice = { retry: new RetryPolicy({ maxAttempts: 2 }) };

			flume.topic("orders");
			flume.on(target, charge, twice);
			flume.on({ topic: "orders", subscription: "refund" }, refund, twice);
			await flume.start();

			await flume.emit("orders", "first", { id: "first" });
			await flume.emit("orders", "second", { id: "second" });
			await flume.emit("orders", "third", { id: "third" });
			await broker.idle();
			clock.advance(lowestFirstRetryDelayMs);
			await broker.idle();
			charge.fix();
			refund.fix();
		});

		it("sends the oldest parked messages back to the subscription as first attempts, up to its limit", async () => {
			const redriven = await flume.redrive(target, { limit: 2 });
			await broker.idle();

			expect([redriven, charge.runs.slice(runsBeforeRedrive)]).toEqual([
				{ moved: 2, skipped: [] },
				[
					["first", 1],
					["second", 1],
				],
			]);
		});

		it("leaves parked only the messages past its limit", async () => {
			await flume.redrive(target, { limit: 2 });

			const parked = await flume.parked(target, { limit: 100 });

			expect(
				parked.map(
					(message) =>
						message.kind === "dead-letter" && [
							message.eventId,
							message.deliveryCount,
						],
				),
			).toEqual([["third", 2]]);
		});

		it("moves each parked message once across redrives", async () => {
			await flume.redrive(target, { limit: 2 });

			const rest = await flume.redrive(target, { limit: 100 });
			await broker.idle();

			expect([
				rest,
				charge.runs.slice(runsBeforeRedrive).map(([id]) => id),
			]).toEqual([{ moved: 1, skipped: [] }, ["first", "second", "third"]]);
		});

		it("sends nothing to a sibling subscription", async () => {
			await flume.redrive(target, { limit: 100 });
			await broker.idle();

			expect(refund.runs.length).toBe(runsBeforeRedrive);
		});

		describe("when a parked record does not decode", () => {
			it("leaves one past the parking frame limit parked and lists it as skipped", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);

				const redriven = await flume.redrive(target, {
					limit: 100,
				});

				expect([
					redriven.skipped,
					await parkedPositions(flume, "charge"),
				]).toEqual([
					[
						{
							kind: "undecodable",
							position: expect.any(String),
							error: anError(FrameTooLargeError, {
								size: MAX_PARKING_FRAME_BYTES + 1,
								maximum: MAX_PARKING_FRAME_BYTES,
							}),
						},
					],
					redriven.skipped.map((message) => message.position),
				]);
			});

			it("leaves it parked and lists it as skipped", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array([4]),
				);

				const redriven = await flume.redrive(target, {
					limit: 100,
				});

				expect([redriven, await parkedPositions(flume, "charge")]).toEqual([
					{
						moved: 3,
						skipped: [
							{
								kind: "undecodable",
								position: expect.any(String),
								error: anError(TruncatedDeadLetterError, { length: 1 }),
							},
						],
					},
					redriven.skipped.map((message) => message.position),
				]);
			});
		});

		describe("when a message was parked as an invalid envelope", () => {
			it("leaves it parked and lists it as skipped", async () => {
				server.state.recordParked(
					ordersSubscription("charge"),
					new DeadLetter({
						body: Uint8Array.of(1),
						details: parkingDetails(charging, {
							source: { cause: "invalid-envelope", messageId: "7", size: 1 },
						}),
					}).toBytes(),
				);

				const redriven = await flume.redrive(target, {
					limit: 100,
				});

				expect({
					redriven,
					parked: await parkedPositions(flume, "charge"),
				}).toEqual({
					redriven: {
						moved: 3,
						skipped: [
							expect.objectContaining({
								kind: "dead-letter",
								cause: "invalid-envelope",
							}),
						],
					},
					parked: redriven.skipped.map((message) => message.position),
				});
			});
		});

		describe("when a codec refused the payload of a parked message", () => {
			it("runs the message on an instance whose codec reads it", async () => {
				const receipt = { topic: "orders", subscription: "receipt" };
				const handler = new RecordingHandler();
				const refusing = await deployment.started(
					(instance) => instance.on(receipt, handler),
					{
						codec: new DecodingCodec(() => {
							throw new Error("the order has no currency");
						}),
					},
				);
				await refusing.emit("orders", "fourth", { id: "fourth" });
				await server.broker(refusing.instanceId).idle();
				await refusing.stop();
				const reading = await deployment.started((instance) =>
					instance.on(receipt, handler),
				);

				const redriven = await reading.redrive(receipt, { limit: 100 });
				await server.broker(reading.instanceId).idle();

				expect([redriven, handler.events.map(({ id }) => id)]).toEqual([
					{ moved: 1, skipped: [] },
					["fourth"],
				]);
			});
		});

		describe("when messages that cannot run again head the parking", () => {
			beforeEach(async () => {
				await flume.redrive(target, { limit: 100 });
				const runnable = new DeadLetter({
					body: broker.published[0].body,
					details: parkingDetails(charging),
				}).toBytes();
				server.state.recordParked(
					ordersSubscription("charge"),
					new Uint8Array([4]),
				);
				server.state.recordParked(ordersSubscription("charge"), runnable);
				server.state.recordParked(ordersSubscription("charge"), runnable);
				server.state.recordParked(ordersSubscription("charge"), runnable);
			});

			it("looks at no more messages than its limit, those it skips included", async () => {
				const redriven = await flume.redrive(target, { limit: 2 });

				const stillParked = await parkedPositions(flume, "charge");
				expect({
					redriven,
					stillParked: stillParked.length,
				}).toEqual({
					redriven: {
						moved: 1,
						skipped: [expect.objectContaining({ kind: "undecodable" })],
					},
					stillParked: 3,
				});
			});

			describe("when it starts after the last one it skipped", () => {
				it("moves the messages behind them", async () => {
					const first = await flume.redrive(target, { limit: 1 });

					const next = await flume.redrive(target, {
						limit: 100,
						after: first.skipped[0].position,
					});

					expect([first.moved, next]).toEqual([0, { moved: 3, skipped: [] }]);
				});
			});
		});

		describe("when the subscription's entries leave nothing to redrive", () => {
			it("refuses a subscription the record does not hold", async () => {
				const refusal = await rejectionOf(
					flume.redrive(
						{ topic: "orders", subscription: "unknown" },
						{ limit: 100 },
					),
				);

				expect(refusal).toEqual(
					anError(ParkingRejectedError, {
						reason: "not-declared",
						target: { topic: "orders", subscription: "unknown" },
					}),
				);
			});

			describe.each(PARKING_REFUSALS)(
				"when %s",
				(_, change, reason, atFault) => {
					it("refuses, and moves nothing", async () => {
						change(server);

						const refusal = await rejectionOf(
							flume.redrive(target, { limit: 100 }),
						);

						expect([
							refusal,
							server.state.parkedEntries(ordersSubscription("charge"), {
								limit: 100,
							}).length,
						]).toEqual([
							anError(ParkingRejectedError, { reason, target: atFault }),
							3,
						]);
					});
				},
			);
		});

		describe("when the broker does not answer before its deadline", () => {
			it("rejects with DeadlineExceededError naming the redrive", async () => {
				broker.holdParkingCalls();
				const redriving = rejectionOf(
					flume.redrive(target, { limit: 1, deadlineMs: 1_000 }),
				);
				await nextTurn();

				clock.advance(1_000);

				expect(await redriving).toEqual(
					anError(DeadlineExceededError, {
						operation: "redrive",
						deadlineMs: 1_000,
					}),
				);
			});
		});

		describe("when it starts after a position no listing returned", () => {
			it("refuses, naming the option", async () => {
				const refusal = await rejectionOf(
					flume.redrive(target, { limit: 1, after: "next" }),
				);

				expect(refusal).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "redrive.after" }),
				);
			});
		});

		describe("when its limit is outside 1 to 100", () => {
			it.each([0, 101, 1.5])("refuses %p", async (limit) => {
				expect(await rejectionOf(flume.redrive(target, { limit }))).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "redrive.limit" }),
				);
			});
		});

		describe("when its target has a field it does not know", () => {
			it("refuses, naming the field", async () => {
				const misspelled = { ...target, namespace: "billing" };

				expect(
					await rejectionOf(flume.redrive(misspelled, { limit: 1 })),
				).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: "redrive.target.namespace",
					}),
				);
			});
		});

		describe("when an option is not one it knows", () => {
			it("refuses, naming the option", async () => {
				const options = { limit: 1, before: "next" };

				expect(await rejectionOf(flume.redrive(target, options))).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "redrive.before" }),
				);
			});
		});
	});
});
