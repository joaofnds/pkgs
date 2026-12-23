import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeadLetter } from "../domain/dead-letter";
import { Envelope } from "../domain/envelope";
import { MAX_PARKING_FRAME_BYTES } from "../domain/frame-limits";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import { DEFAULT_PARKING_AGE_MS } from "../domain/subscription";
import {
	CloseIncompleteError,
	DeadlineExceededError,
	DeclarationIncompleteError,
	DeliveryMode,
	DuplicateSubscriptionError,
	type Event,
	type EventHandler,
	Flume,
	FlumeAlreadyStartedError,
	FlumeBusyError,
	type FlumeInstance,
	FlumeStoppedError,
	FrameTooLargeError,
	InvalidDeclarationError,
	InvalidEventIdError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	JsonCodec,
	type ParkedMessage,
	ParkingAddress,
	ParkingRejectedError,
	ParkingRejectedReason,
	PermanentFailure,
	PublishRefusedError,
	PublishRejectedError,
	RegistrationClosedError,
	Retention,
	RetireRejectedError,
	RetryPolicy,
	RollbackFailedError,
	StopFailedError,
	Subscription,
	type SubscriptionHealth,
	SystemClock,
	Topic,
	TopologyEntry,
	TopologyLostError,
	TopologyMismatchError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
	TruncatedDeadLetterError,
	WorkerRollbackFailedError,
	WorkerStopFailedError,
} from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { ParkingLostError } from "../ports/parking-lost-error";
import { TopologyEntryAddress } from "../ports/topology-store";
import { SystemRandom } from "../random/system-random";
import { anError } from "../test-support/an-error";
import { advanceInSteps } from "../test-support/clock-steps";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { rejectionOf } from "../test-support/rejection-of";
import { StoppingProbe } from "../test-support/stopping-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { LENGTH_READ_PERIOD_MS } from "./topic-capacity";

function billingSubscription({
	topic,
	name,
	handler = new RecordingHandler(),
}: {
	readonly topic: string;
	readonly name: string;
	readonly handler?: EventHandler;
}): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "billing",
		name,
		handler,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
}

function retired(server: FakeServer, address: TopologyEntryAddress): void {
	const stored = server.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to retire");

	const tombstone = TopologyEntry.decode(stored.bytes, address.kind).retire();
	server.replaceEntry(address, {
		current: stored.bytes,
		next: tombstone.encode(),
	});
}

function retireTopic(server: FakeServer, topic: string): void {
	retired(server, { kind: "topic", topic: new Topic(topic) });
}

function retireSubscription(server: FakeServer, name: string): void {
	retired(server, {
		kind: "subscription",
		subscription: billingSubscription({
			topic: "orders",
			name,
			handler: new RecordingHandler(),
		}),
	});
}

function rewritten(
	server: FakeServer,
	address: TopologyEntryAddress,
	change: { version?: number; settings?: Record<string, unknown> },
): Uint8Array {
	const stored = server.readEntry(address);
	if (stored.kind === "absent") throw new Error("no entry to rewrite");

	const entry = JSON.parse(new TextDecoder().decode(stored.bytes));
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			...entry,
			...change,
			settings: { ...entry.settings, ...change.settings },
		}),
	);
	server.replaceEntry(address, { current: stored.bytes, next: bytes });
	return bytes;
}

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
			rewritten(server, subscriptionAddress("charge"), {
				settings: { delivery: DeliveryMode.Broadcast },
			}),
		"broadcast",
	],
	[
		"the subscription's entry holds an unsupported version",
		(server) =>
			rewritten(server, subscriptionAddress("charge"), { version: 99 }),
		"unsupported-record-version",
	],
	[
		"the topic's entry is invalid",
		(server) =>
			rewritten(server, topicAddress("orders"), {
				settings: { maxAgeMs: -1 },
			}),
		"invalid-record",
	],
];

function topicAddress(topic: string): TopologyEntryAddress {
	return { kind: "topic", topic: new Topic(topic) };
}

function subscriptionAddress(name: string): TopologyEntryAddress {
	return {
		kind: "subscription",
		subscription: billingSubscription({
			topic: "orders",
			name,
			handler: new RecordingHandler(),
		}),
	};
}

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	const lowestRetryDelaysMs = [500, 1_000, 2_000, 4_000];
	const [lowestFirstRetryDelayMs] = lowestRetryDelaysMs;
	const permissionRefused = new Error(
		"NOPERM this user has no permissions to run XGROUP",
	);
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let owners: Flume[];

	beforeEach(() => {
		owners = [];
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		probe = new FakeProbe();
		flume = new Flume({
			namespace: "billing",
			broker: server.connect,
			codec: new JsonCodec(),
			clock,
			random: new FakeRandom(lowestJitter),
			probe,
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() =>
		Promise.all([flume.stop(), ...owners.map((owner) => owner.stop())]),
	);

	function chargingAndRefunding(options: { stopDeadlineMs?: number } = {}): {
		instance: Flume;
		broker: FakeBroker;
	} {
		const instance = new Flume({
			namespace: "billing",
			broker: server.connect,
			clock,
			probe: new FakeProbe(),
			...options,
		});
		instance.topic("orders");
		instance.on("orders", "charge", new RecordingHandler());
		instance.on("orders", "refund", new RecordingHandler());
		return { instance, broker: server.broker(instance.instanceId) };
	}

	async function declaredByAnotherNamespace(topic: string): Promise<void> {
		const owner = new Flume({
			namespace: "orders",
			broker: server.connect,
			probe: new FakeProbe(),
		});
		owners.push(owner);
		owner.topic(topic);
		await owner.start();
	}

	it("exposes its namespace", () => {
		expect(flume.namespace).toBe("billing");
	});

	it("draws its instance id from the injected random source", () => {
		expect(flume.instanceId).toBe("0001020304050607");
	});

	it("emits a durable framed event", async () => {
		flume.topic("user.created");
		await flume.start();
		await flume.emit("user.created", { userId: "1" });

		expect(broker.published).toHaveLength(1);
		const envelope = Envelope.parse(broker.published[0].body);
		expect(new JsonCodec().decode(envelope.payload)).toEqual({ userId: "1" });
	});

	it("stamps an emitted event from the injected clock", async () => {
		flume.topic("user.created");
		await flume.start();
		await flume.emit("user.created", "payload");

		expect(Envelope.parse(broker.published[0].body).dispatchedAt).toEqual(
			startedAt,
		);
	});

	it("names an emitted event from the injected random source", async () => {
		flume.topic("user.created");
		await flume.start();
		await flume.emit("user.created", "payload");

		expect(Envelope.parse(broker.published[0].body).id).toMatchObject({
			producer: "billing",
			value: "fake-id-1",
		});
	});

	it("starts consuming a registered subscription", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on("user.created", "send-welcome", handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.created",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(true);
	});

	it("stops consuming when stopped", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on("user.created", "send-welcome", handler);
		await flume.start();

		await flume.stop();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.created",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(false);
	});

	it("delivers under the namespace kept apart from the subscription name", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on("user.created", "send-welcome", handler);
		await flume.start();

		await flume.emit("user.created", { id: 1 });
		await broker.idle();

		expect(handler.payloads()).toEqual([{ id: 1 }]);
	});

	it("jitters a failed delivery's retry from the injected random source", async () => {
		const handler = new RecordingHandler();
		handler.shouldFail = true;
		flume.topic("orders");
		flume.on("orders", "charge", handler);
		await flume.start();

		await flume.emit("orders", "one");
		await broker.idle();

		expect(broker.deliveries[0].retryDelayMs).toBe(500);
	});

	describe("when a handler runs past the deadline its subscription declares", () => {
		const HANDLER_DEADLINE_MS = 1_000;
		let first: AbortSignal;

		beforeEach(async () => {
			const runs = [
				Promise.withResolvers<AbortSignal>(),
				Promise.withResolvers<AbortSignal>(),
			];
			let started = 0;
			flume.topic("orders");
			flume.on(
				"orders",
				"charge",
				{
					async handle(_event, context) {
						runs[started++]?.resolve(context.signal);
						await new Promise((resolve) =>
							context.signal.addEventListener("abort", resolve),
						);
					},
				},
				{ handlerDeadlineMs: HANDLER_DEADLINE_MS },
			);
			await flume.start();
			await flume.emit("orders", "one");
			first = await runs[0].promise;

			clock.advance(HANDLER_DEADLINE_MS);
			await broker.idle();
			clock.advance(lowestFirstRetryDelayMs);
			await runs[1].promise;
		});

		afterEach(() => clock.advance(HANDLER_DEADLINE_MS));

		it("aborts the handler", () => {
			expect(first.aborted).toBe(true);
		});

		it("hands its delivery back", () => {
			expect(broker.deliveries[0].nacked).toBe(true);
		});
	});

	it("allows the same name on different topics", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on("user.created", "send-welcome", handler);
		flume.topic("user.deleted");
		flume.on("user.deleted", "send-welcome", handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.deleted",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(true);
	});

	describe("when a handler keeps failing under the default of five attempts", () => {
		let handler: RecordingHandler;

		beforeEach(async () => {
			handler = new RecordingHandler();
			handler.shouldFail = true;
			flume.topic("orders");
			flume.on("orders", "charge", handler);
			await flume.start();

			await flume.emit("orders", "one");
			await broker.idle();
			for (const delayMs of lowestRetryDelaysMs) {
				clock.advance(delayMs);
				await broker.idle();
			}
		});

		it("runs it on deliveries 1 to 5", () => {
			expect(broker.deliveries.map((msg) => msg.deliveryCount)).toEqual([
				1, 2, 3, 4, 5,
			]);
			expect(handler.events).toHaveLength(5);
		});

		it("parks the fifth delivery as exhausted", () => {
			const parked = broker.publishedTo(
				billingSubscription({
					topic: "orders",
					name: "charge",
					handler,
				}).parkingAddress(),
			);

			expect(
				parked.map((record) => DeadLetter.parse(record.body).details.source),
			).toEqual([{ cause: "exhausted" }]);
		});
	});

	describe("when a failing delivery's message nears its topic's age", () => {
		const maxAgeMs = 60_000;
		const nearAgeMs = 55_000;
		let serverClock: FakeClock;
		let agedServer: FakeServer;
		let aged: Flume;
		let agedBroker: FakeBroker;
		let handler: RecordingHandler;

		beforeEach(() => {
			serverClock = new FakeClock(startedAt);
			agedServer = new FakeServer({ clock: serverClock });
			aged = new Flume({
				namespace: "billing",
				broker: agedServer.connect,
				codec: new JsonCodec(),
				clock,
				random: new FakeRandom(lowestJitter),
				probe: new FakeProbe(),
			});
			owners.push(aged);
			agedBroker = agedServer.broker(aged.instanceId);
			handler = new RecordingHandler();
			handler.shouldFail = true;
			aged.on("orders", "charge", handler, { leaseMs: 5_000 });
		});

		async function declaredAndStarted(): Promise<void> {
			aged.topic("orders", {
				retention: Retention.untilAcknowledged({ maxAgeMs }),
			});
			await aged.start();
		}

		async function emittedAndFailed(): Promise<void> {
			await aged.emit("orders", "one");
			await agedBroker.idle();
		}

		function parkedCauses(): unknown[] {
			return agedBroker
				.publishedTo(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler,
					}).parkingAddress(),
				)
				.map((record) => DeadLetter.parse(record.body).details.source);
		}

		it("parks it as retention-deadline when the server stored it too long ago for a retry", async () => {
			await declaredAndStarted();
			serverClock.set(new Date(startedAt.getTime() - nearAgeMs));

			await emittedAndFailed();

			expect([handler.events.length, parkedCauses()]).toEqual([
				1,
				[{ cause: "retention-deadline" }],
			]);
		});

		it("retries it while its next retry and lease fit inside its topic's age", async () => {
			await declaredAndStarted();

			await emittedAndFailed();

			expect([agedBroker.deliveries[0].nacked, parkedCauses()]).toEqual([
				true,
				[],
			]);
		});

		it("retries a redriven delivery whatever its topic's age, since its redrive route has none", async () => {
			await declaredAndStarted();
			serverClock.set(new Date(startedAt.getTime() - nearAgeMs));
			await emittedAndFailed();

			await aged.redrive("orders", "charge", { limit: 10 });
			await agedBroker.idle();

			expect([agedBroker.deliveries[1].nacked, parkedCauses()]).toEqual([
				true,
				[{ cause: "retention-deadline" }],
			]);
		});

		it("measures its time left by the server's clock when the instance's clock runs ahead", async () => {
			serverClock.set(new Date(startedAt.getTime() - nearAgeMs));
			await declaredAndStarted();

			await emittedAndFailed();

			expect(parkedCauses()).toEqual([]);
		});

		it("follows the server's clock on each periodic re-read", async () => {
			await declaredAndStarted();
			clock.advance(60_000);
			serverClock.set(new Date(startedAt.getTime() + 60_000 - nearAgeMs));
			await nextTurn();

			await emittedAndFailed();

			expect(parkedCauses()).toEqual([]);
		});

		it("takes the age of a topic another namespace declares after the start", async () => {
			await aged.start();
			const owner = new Flume({
				namespace: "orders",
				broker: agedServer.connect,
				probe: new FakeProbe(),
			});
			owners.push(owner);
			owner.topic("orders", {
				retention: Retention.untilAcknowledged({ maxAgeMs }),
			});
			await owner.start();
			clock.advance(60_000);
			await nextTurn();
			serverClock.set(new Date(startedAt.getTime() - nearAgeMs));

			await emittedAndFailed();

			expect(parkedCauses()).toEqual([{ cause: "retention-deadline" }]);
		});
	});

	describe("sweep", () => {
		const maxAgeMs = 60_000;
		const firstSweepMs = 4_800;
		const firstSweepOfDefaultAgeMs = 48_000;
		const refused = new TopologyReadRefusedError("disconnected");

		function sweepFailures(): string[] {
			return probe.sweepFailedCalls.map(({ topic }) => topic.name);
		}

		it("reports in its status what a sweep removed before a subscription received it, by cause and bound", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			await flume.emit("orders", "one");
			const late = new Flume({
				namespace: "audit",
				broker: server.connect,
				clock,
				probe: new FakeProbe(),
			});
			owners.push(late);
			late.on("orders", "record", new RecordingHandler(), {
				from: "retained",
			});
			await late.declare();

			await advanceInSteps(clock, { steps: 14, stepMs: firstSweepMs });

			expect(flume.status().gaps).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					neverDelivered: { count: 1, bound: "exact" },
					removedWhilePending: { count: 0, bound: "exact" },
					unknown: { count: 0, bound: "unknown" },
					parkedExpired: { count: 0, bound: "exact" },
					parkedUnknown: { count: 0, bound: "unknown" },
				},
			]);
		});

		it("reports in its status the backlog the broker last read for each subscription", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			const idle = new Flume({
				namespace: "audit",
				broker: server.connect,
				clock,
				probe: new FakeProbe(),
			});
			owners.push(idle);
			idle.on("orders", "record", new RecordingHandler());
			await idle.declare();
			await flume.emit("orders", "one");
			await flume.emit("orders", "two");

			await advanceInSteps(clock, { steps: 2, stepMs: firstSweepMs });

			expect(flume.status().backlog).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					lag: 2,
					parked: 0,
				},
			]);
		});

		it("reports each count a sweep adds to a subscription's gap totals through the probe", async () => {
			flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
			await flume.start();
			await flume.emit("orders", "one");
			const late = new Flume({
				namespace: "audit",
				broker: server.connect,
				clock,
				probe: new FakeProbe(),
			});
			owners.push(late);
			late.on("orders", "record", new RecordingHandler(), {
				from: "retained",
			});
			await late.declare();

			await advanceInSteps(clock, { steps: 14, stepMs: firstSweepMs });

			expect(probe.gapCalls).toEqual([
				{
					topic: "orders",
					namespace: "audit",
					subscription: "record",
					cause: "never-delivered",
					count: 1,
					bound: "exact",
				},
			]);
		});

		it("sweeps the topic of a subscription it only consumes", async () => {
			flume.on("orders", "charge", new RecordingHandler());
			await declaredByAnotherNamespace("orders");
			await flume.start();
			broker.failSweepsWith(refused);

			clock.advance(firstSweepOfDefaultAgeMs);
			await nextTurn();

			expect(sweepFailures()).toEqual(["orders"]);
		});

		describe("when a parked message passes its subscription's parking age", () => {
			const parkingAgeMs = 3_600_000;

			beforeEach(async () => {
				flume.topic("orders");
				flume.on(
					"orders",
					"charge",
					{
						handle: async () => {
							throw new PermanentFailure("the card is declined");
						},
					},
					{ parkingAgeMs },
				);
				await flume.start();
				await flume.emit("orders", "one", { id: "one" });
				await broker.idle();
			});

			it("removes it from the subscription's parked messages", async () => {
				await advanceInSteps(clock, { steps: 62, stepMs: 60_000 });

				expect(await flume.parked("orders", "charge", { limit: 100 })).toEqual(
					[],
				);
			});

			it("keeps it until its parking age has passed", async () => {
				await advanceInSteps(clock, { steps: 59, stepMs: 60_000 });

				expect(
					await flume.parked("orders", "charge", { limit: 100 }),
				).toHaveLength(1);
			});

			it("counts it as parked in the subscription's backlog while it keeps it", async () => {
				await advanceInSteps(clock, { steps: 59, stepMs: 60_000 });

				expect(flume.status().backlog).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						lag: 0,
						parked: 1,
					},
				]);
			});

			it("no longer counts it as parked once its parking age has passed", async () => {
				await advanceInSteps(clock, { steps: 62, stepMs: 60_000 });

				expect(flume.status().backlog).toEqual([
					expect.objectContaining({ subscription: "charge", parked: 0 }),
				]);
			});

			it("reports it in the subscription's status and through the probe", async () => {
				await advanceInSteps(clock, { steps: 62, stepMs: 60_000 });

				expect({
					gaps: flume.status().gaps,
					expired: probe.parkedExpiredCalls,
				}).toEqual({
					gaps: [
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							neverDelivered: { count: 0, bound: "exact" },
							removedWhilePending: { count: 0, bound: "exact" },
							unknown: { count: 0, bound: "unknown" },
							parkedExpired: { count: 1, bound: "exact" },
							parkedUnknown: { count: 0, bound: "unknown" },
						},
					],
					expired: [
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							count: 1,
							bound: "exact",
						},
					],
				});
			});
		});

		describe("when a sweep fails", () => {
			it("reports the failure for the topic", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();
				broker.failSweepsWith(refused);

				clock.advance(firstSweepMs);
				await nextTurn();

				expect(probe.sweepFailedCalls).toEqual([
					{
						topic: { name: "orders" },
						error: expect.objectContaining({ name: refused.name }),
					},
				]);
			});
		});

		describe("when stopped", () => {
			it("sweeps no more", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();

				await flume.stop();
				clock.advance(firstSweepMs);
				await nextTurn();

				expect(broker.sweeps).toBe(0);
			});

			it("closes the broker only once a sweep in progress ends", async () => {
				flume.topic("orders", { retention: Retention.window({ maxAgeMs }) });
				await flume.start();
				const release = broker.holdSweeps();
				clock.advance(firstSweepMs);
				await nextTurn();

				const stopped = flume.stop();
				await nextTurn();
				const connectedWhileSweeping = broker.connected;
				release();
				await stopped;

				expect({ connectedWhileSweeping, connected: broker.connected }).toEqual(
					{
						connectedWhileSweeping: true,
						connected: false,
					},
				);
			});

			describe("when a sweep is in flight at the stop", () => {
				let stopping: Promise<unknown>;
				let release: () => void;

				beforeEach(async () => {
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs }),
					});
					await flume.start();
					release = broker.holdSweeps();
					clock.advance(firstSweepMs);
					await nextTurn();

					stopping = rejectionOf(flume.stop());
					await nextTurn();
				});

				afterEach(async () => {
					clock.advance(30_000);
					await stopping;
					release();
				});

				it("waits for the sweep", async () => {
					clock.advance(29_999);

					expect(await settlesWithinATurn(stopping)).toBe(false);
				});

				it("rejects at the deadline, leaving the sweep", async () => {
					clock.advance(30_000);

					expect(await stopping).toEqual(
						anError(DeadlineExceededError, {
							operation: "stop",
							deadlineMs: 30_000,
						}),
					);
				});

				it("closes the broker", async () => {
					clock.advance(30_000);

					await stopping;

					expect(broker.connected).toBe(false);
				});
			});
		});
	});

	describe("parked", () => {
		const declines: EventHandler = {
			handle: async () => {
				throw new PermanentFailure("the card is declined");
			},
		};

		beforeEach(async () => {
			flume.topic("orders");
			flume.on("orders", "charge", declines);
			flume.on("orders", "refund", declines);
			await flume.start();

			for (const id of ["first", "second", "third"])
				await flume.emit("orders", id, { id });
			await broker.idle();
		});

		function described(listed: readonly ParkedMessage[]): unknown[] {
			return listed.map((message) =>
				message.kind === "dead-letter"
					? [
							message.eventId?.value,
							message.cause,
							message.deliveryCount,
							message.parkedAt,
						]
					: message,
			);
		}

		it("lists a subscription's parked messages oldest first, with why and when each was parked", async () => {
			const listed = await flume.parked("orders", "charge", { limit: 100 });

			expect(described(listed)).toEqual([
				["first", "permanent-failure", 1, startedAt],
				["second", "permanent-failure", 1, startedAt],
				["third", "permanent-failure", 1, startedAt],
			]);
		});

		it("lists each original as the broker delivered it", async () => {
			const listed = await flume.parked("orders", "charge", { limit: 1 });

			expect(
				listed.map((message) => message.kind === "dead-letter" && message.body),
			).toEqual([broker.deliveries[0].body]);
		});

		it("lists at most its limit, and starts after the position it is given", async () => {
			const first = await flume.parked("orders", "charge", { limit: 2 });
			const rest = await flume.parked("orders", "charge", {
				limit: 2,
				after: first[1].position,
			});

			expect([described(first), described(rest)]).toEqual([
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
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: declines,
					}).parkingAddress(),
					new Uint8Array([4]),
				);
				const listed = await flume.parked("orders", "charge", { limit: 100 });

				expect(listed.at(-1)).toEqual({
					kind: "undecodable",
					position: expect.any(String),
					error: new TruncatedDeadLetterError(1),
				});
			});

			it("lists one past the parking frame limit with the frame's size", async () => {
				server.record(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: declines,
					}).parkingAddress(),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);
				const listed = await flume.parked("orders", "charge", { limit: 100 });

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
						await rejectionOf(flume.parked("orders", "charge", { limit: 100 })),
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
					await rejectionOf(flume.parked("orders", "unknown", { limit: 100 })),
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
				const listing = flume.parked("orders", "charge", {
					limit: 1,
					deadlineMs: 1_000,
				});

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
					await rejectionOf(flume.parked("orders", "charge", { limit: 1 })),
				).toBeInstanceOf(FlumeStoppedError);
			});
		});

		describe("when its limit is outside 1 to 100", () => {
			it.each([0, 101, 1.5])("refuses %p", async (limit) => {
				expect(
					await rejectionOf(flume.parked("orders", "charge", { limit })),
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
		class DecliningUntilFixed implements EventHandler {
			readonly runs: [string, number][] = [];
			fixed = false;

			async handle(event: Event): Promise<void> {
				this.runs.push([event.id, event.deliveryCount]);
				if (!this.fixed) throw new Error("the card is declined");
			}
		}

		let charge: DecliningUntilFixed;
		let refund: DecliningUntilFixed;

		beforeEach(async () => {
			charge = new DecliningUntilFixed();
			refund = new DecliningUntilFixed();
			const twice = { retry: new RetryPolicy({ maxAttempts: 2 }) };
			flume.topic("orders");
			flume.on("orders", "charge", charge, twice);
			flume.on("orders", "refund", refund, twice);
			await flume.start();

			for (const id of ["first", "second", "third"])
				await flume.emit("orders", id, { id });
			await broker.idle();
			clock.advance(lowestFirstRetryDelayMs);
			await broker.idle();
			charge.fixed = true;
			refund.fixed = true;
		});

		it("sends the oldest parked messages back to the subscription as first attempts, up to its limit", async () => {
			const redriven = await flume.redrive("orders", "charge", { limit: 2 });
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
			await flume.redrive("orders", "charge", { limit: 2 });

			const parked = await flume.parked("orders", "charge", { limit: 100 });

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
			await flume.redrive("orders", "charge", { limit: 2 });

			const rest = await flume.redrive("orders", "charge", { limit: 100 });
			await broker.idle();

			expect([rest, charge.runs.slice(6).map(([id]) => id)]).toEqual([
				{ moved: 1, skipped: [] },
				["first", "second", "third"],
			]);
		});

		it("sends nothing to a sibling subscription", async () => {
			await flume.redrive("orders", "charge", { limit: 100 });
			await broker.idle();

			expect(refund.runs.length).toBe(6);
		});

		function chargeParking(): ParkingAddress {
			return billingSubscription({
				topic: "orders",
				name: "charge",
				handler: charge,
			}).parkingAddress();
		}

		async function parkedInTheBroker(): Promise<number> {
			const entries = await broker.parking.list(
				billingSubscription({
					topic: "orders",
					name: "charge",
					handler: charge,
				}),
				{ limit: 100 },
				new AbortController().signal,
			);
			return entries.length;
		}

		async function stillParked(): Promise<unknown[]> {
			const parked = await flume.parked("orders", "charge", { limit: 100 });
			return parked.map((message) => message.position);
		}

		describe("when a parked record does not decode", () => {
			it("leaves one past the parking frame limit parked and lists it as skipped", async () => {
				server.record(
					chargeParking(),
					new Uint8Array(MAX_PARKING_FRAME_BYTES + 1),
				);

				const redriven = await flume.redrive("orders", "charge", {
					limit: 100,
				});

				expect([redriven.skipped, await stillParked()]).toEqual([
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
				server.record(chargeParking(), new Uint8Array([4]));

				const redriven = await flume.redrive("orders", "charge", {
					limit: 100,
				});

				expect([redriven, await stillParked()]).toEqual([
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
					chargeParking(),
					new DeadLetter({
						body: Uint8Array.of(1),
						details: {
							source: { cause: "invalid-envelope", brokerId: "7" },
							destination: chargeParking(),
							deliveryCount: 1,
							parkedAt: startedAt,
						},
					}).toBytes(),
				);

				const redriven = await flume.redrive("orders", "charge", {
					limit: 100,
				});

				expect([
					redriven.moved,
					redriven.skipped.map(
						(message) => message.kind === "dead-letter" && message.cause,
					),
					await stillParked(),
				]).toEqual([
					3,
					["invalid-envelope"],
					redriven.skipped.map((message) => message.position),
				]);
			});
		});

		describe("when messages that cannot run again head the parking", () => {
			it("reads past them until it moves its limit", async () => {
				await flume.redrive("orders", "charge", { limit: 100 });
				const runnable = new DeadLetter({
					body: broker.published[0].body,
					details: {
						source: { cause: "exhausted" },
						destination: chargeParking(),
						deliveryCount: 2,
						parkedAt: startedAt,
					},
				}).toBytes();
				server.record(chargeParking(), new Uint8Array([4]));
				server.record(chargeParking(), runnable);
				server.record(chargeParking(), runnable);
				server.record(chargeParking(), runnable);

				const redriven = await flume.redrive("orders", "charge", {
					limit: 2,
				});

				expect([
					redriven.moved,
					redriven.skipped.map((message) => message.kind),
					(await stillParked()).length,
				]).toEqual([2, ["undecodable"], 2]);
			});
		});

		describe("when the subscription's entries leave nothing to redrive", () => {
			it.each(PARKING_REFUSALS)(
				"refuses when %s, and moves nothing",
				async (_, change, reason) => {
					change(server);

					const refusal = await rejectionOf(
						flume.redrive("orders", "charge", { limit: 100 }),
					);

					expect([refusal, await parkedInTheBroker()]).toEqual([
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
					flume.redrive("orders", "unknown", { limit: 100 }),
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
				const redrive = flume.redrive("orders", "charge", {
					limit: 1,
					deadlineMs: 1_000,
				});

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
					await rejectionOf(flume.redrive("orders", "charge", { limit })),
				).toEqual(
					new InvalidFlumeConfigurationError({
						field: "redrive.limit",
						requirement: "an integer from 1 through 100",
					}),
				);
			});
		});
	});

	describe("event id", () => {
		async function handled(id?: string) {
			const handler = new RecordingHandler();
			flume.topic("orders");
			flume.on("orders", "charge", handler);
			await flume.start();
			await flume.emit("orders", "one", { id });
			await broker.idle();

			return handler.events[0];
		}

		it("hands the caller's id to the handler with the producing namespace", async () => {
			expect(await handled("order-42")).toMatchObject({
				id: "order-42",
				producer: "billing",
			});
		});

		it("hands an assigned id to the handler when the caller passes none", async () => {
			expect(await handled()).toMatchObject({ id: "fake-id-1" });
		});

		it.each([
			["one character", "a"],
			["128 characters", "a".repeat(128)],
			["the lowest and highest printable characters", "!~"],
		])("publishes an id of %s as given", async (_, id) => {
			flume.topic("orders");
			await flume.start();
			await flume.emit("orders", "one", { id });

			expect(Envelope.parse(broker.published[0].body).id.value).toBe(id);
		});

		describe("when the id is invalid", () => {
			it.each([
				["that is empty", ""],
				["of 129 characters", "a".repeat(129)],
				["holding a space", "order 42"],
				["holding a character above 0x7E", "order-é"],
				["holding DEL", "order-\u007f"],
			])("refuses an id %s before sending it", async (_, id) => {
				const emitted = flume.emit("orders", "one", { id });

				expect(await rejectionOf(emitted)).toEqual(
					expect.objectContaining({ constructor: InvalidEventIdError, id }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});
	});

	describe("start", () => {
		it("connects the broker", async () => {
			await flume.start();

			expect(broker.connected).toBe(true);
		});

		it("writes each declared topic's record entry at the server time", async () => {
			flume.topic("orders", {
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			});

			await flume.start();

			expect(server.topicEntry("orders")).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it("writes each registered subscription's record entry", async () => {
			flume.topic("orders");
			flume.on("orders", "charge", new RecordingHandler());

			await flume.start();

			expect(
				server.subscriptionEntry({
					topic: "orders",
					namespace: "billing",
					name: "charge",
				}),
			).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 5,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
		});

		it("writes a subscription's declared lease to its record entry", async () => {
			flume.topic("orders");
			flume.on("orders", "charge", new RecordingHandler(), { leaseMs: 5_000 });

			await flume.start();

			expect(
				server.subscriptionEntry({
					topic: "orders",
					namespace: "billing",
					name: "charge",
				}),
			).toMatchObject({ settings: { leaseMs: 5_000 } });
		});

		it("writes a subscription's declared parking age to its record entry", async () => {
			flume.topic("orders");
			flume.on("orders", "charge", new RecordingHandler(), {
				parkingAgeMs: 3_600_000,
			});

			await flume.start();

			expect(
				server.subscriptionEntry({
					topic: "orders",
					namespace: "billing",
					name: "charge",
				}),
			).toMatchObject({ settings: { parkingAgeMs: 3_600_000 } });
		});

		it("declares a topic with no retention as untilAcknowledged for 7 days", async () => {
			flume.topic("orders");

			await flume.start();

			expect(server.topicEntry("orders")).toMatchObject({
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 604_800_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		describe("when the broker already holds the declared resources", () => {
			const charge = billingSubscription({
				topic: "orders",
				name: "charge",
				handler: new RecordingHandler(),
			});

			beforeEach(() => {
				server.seedTopic(new Topic("orders"), [
					{ field: "max_msgs", declared: -1, actual: 1_000 },
					{ field: "replicas", declared: 1, actual: 1 },
				]);
				server.seedPosition(charge, [
					{ field: "ack_wait", declared: 30_000, actual: 5_000 },
				]);
			});

			it("writes each resource's record entry", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect([
					server.topicEntry("orders"),
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				]).toEqual([
					expect.objectContaining({ owner: "billing", state: "active" }),
					expect.objectContaining({ owner: "billing", state: "active" }),
				]);
			});

			it("reports each broker setting that differs as topology drift", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						field: "ack_wait",
						declared: 30_000,
						actual: 5_000,
					},
				]);
			});

			it("reports the drift in its status", async () => {
				flume.topic("orders");

				await flume.start();

				expect(flume.status().drift).toEqual([
					{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
				]);
			});
		});

		describe("when an earlier instance declared different settings", () => {
			const hourly = Retention.untilAcknowledged({ maxAgeMs: 3_600_000 });
			const daily = Retention.untilAcknowledged({ maxAgeMs: 86_400_000 });
			let released: PromiseWithResolvers<void>;
			const untilReleased: EventHandler = { handle: () => released.promise };

			beforeEach(() => {
				released = Promise.withResolvers<void>();
			});

			afterEach(() => released.resolve());

			async function declaredEarlier(
				declare: (earlier: Flume) => void,
				namespace = "billing",
			) {
				const earlier = new Flume({
					namespace,
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(earlier);
				declare(earlier);
				await earlier.start();
			}

			it("reports a topic setting its record holds differently as topology drift", async () => {
				await declaredEarlier((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: daily });

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{
						topic: "orders",
						field: "maxAgeMs",
						declared: 86_400_000,
						actual: 3_600_000,
					},
				]);
			});

			it("extends a delivery it holds every third of the lease its record holds", async () => {
				const earlier = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(earlier);
				earlier.topic("orders");
				earlier.on("orders", "charge", new RecordingHandler(), {
					leaseMs: 6_000,
				});
				await earlier.declare();
				flume.topic("orders");
				flume.on("orders", "charge", untilReleased, { leaseMs: 60_000 });
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();

				await advanceInSteps(clock, { steps: 3, stepMs: 2_000 });

				expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([3]);
			});

			async function reconcileLease(leaseMs: number): Promise<void> {
				const reconciler = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(reconciler);
				reconciler.topic("orders");
				reconciler.on("orders", "charge", new RecordingHandler(), { leaseMs });
				await reconciler.declare({ reconcile: true });
			}

			it("extends a delivery it holds every third of the lease a reconcile records, from the next re-read", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", untilReleased, { leaseMs: 6_000 });
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();
				await reconcileLease(60_000);
				await advanceInSteps(clock, { steps: 31, stepMs: 2_000 });
				const [held] = broker.deliveries;
				const extendedUnderOldLease = held.extensions;

				await advanceInSteps(clock, { steps: 6, stepMs: 10_000 });

				expect([extendedUnderOldLease, held.extensions]).toEqual([31, 34]);
			});

			it("extends a delivery it holds at once when a re-read finds a shorter lease, so the broker gives it to no one else", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", untilReleased, { leaseMs: 60_000 });
				await flume.start();
				await reconcileLease(6_000);
				await advanceInSteps(clock, { steps: 59, stepMs: 1_000 });
				await flume.emit("orders", 1);
				await nextTurn();

				await advanceInSteps(clock, { steps: 7, stepMs: 1_000 });

				expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([4]);
			});

			it("sends no extension for a delivery it settled before a reconciled lease reaches it", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler(), {
					leaseMs: 60_000,
				});
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();
				await reconcileLease(6_000);

				await advanceInSteps(clock, { steps: 7, stepMs: 10_000 });

				expect(
					broker.deliveries.map(({ extensions, fencedExtensions }) => ({
						extensions,
						fencedExtensions,
					})),
				).toEqual([{ extensions: 0, fencedExtensions: 0 }]);
			});

			it("reports a subscription setting its record holds differently as topology drift", async () => {
				await declaredEarlier((earlier) => {
					earlier.topic("orders");
					earlier.on("orders", "charge", new RecordingHandler(), {
						retry: new RetryPolicy({ maxAttempts: 3 }),
					});
				});
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler(), {
					retry: new RetryPolicy({ maxAttempts: 7 }),
				});

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						field: "maxAttempts",
						declared: 7,
						actual: 3,
					},
				]);
			});

			it("parks a failing delivery after the maximum attempts its record holds, not the ones it declares", async () => {
				const earlier = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				earlier.topic("orders");
				earlier.on("orders", "charge", new RecordingHandler(), {
					retry: new RetryPolicy({ maxAttempts: 5 }),
				});
				await earlier.declare();
				const handler = new RecordingHandler();
				handler.shouldFail = true;
				flume.topic("orders");
				flume.on("orders", "charge", handler, {
					retry: new RetryPolicy({ maxAttempts: 3 }),
				});
				await flume.start();

				await flume.emit("orders", "one");
				await broker.idle();
				for (const delayMs of lowestRetryDelaysMs) {
					clock.advance(delayMs);
					await broker.idle();
				}

				expect({
					runs: handler.events.length,
					parked: probe.parkedCalls.map(({ cause, msg }) => [
						cause,
						msg.deliveryCount,
					]),
				}).toEqual({ runs: 5, parked: [["exhausted", 5]] });
			});

			it("leaves the record entry as the earlier instance wrote it", async () => {
				await declaredEarlier((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: daily });

				await flume.start();

				expect(server.topicEntry("orders")).toMatchObject({
					settings: { maxAgeMs: 3_600_000 },
				});
			});

			it("reports no drift once its declaration matches the record", async () => {
				await declaredEarlier((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: hourly });

				await flume.start();

				expect(flume.status().drift).toEqual([]);
			});

			describe("when a reconcile changes the record while it runs", () => {
				const attempts = (maxAttempts: number) => ({
					retry: new RetryPolicy({ maxAttempts }),
				});

				async function startedWith({
					recorded,
					declared,
				}: {
					readonly recorded: number;
					readonly declared: number;
				}) {
					await declaredEarlier((earlier) => {
						earlier.topic("orders");
						earlier.on(
							"orders",
							"charge",
							new RecordingHandler(),
							attempts(recorded),
						);
					});
					flume.topic("orders");
					const health = flume.on(
						"orders",
						"charge",
						new RecordingHandler(),
						attempts(declared),
					);
					await flume.start();
					return health;
				}

				async function reconciledTo(maxAttempts: number) {
					const reconciler = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});
					reconciler.topic("orders");
					reconciler.on(
						"orders",
						"charge",
						new RecordingHandler(),
						attempts(maxAttempts),
					);
					await reconciler.declare({ reconcile: true });
				}

				const maxAttemptsDrift = ({
					declared,
					actual,
				}: {
					readonly declared: number;
					readonly actual: number;
				}) => ({
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "maxAttempts",
					declared,
					actual,
				});

				it("reports no drift once a period passes after the record matches its declaration", async () => {
					await startedWith({ recorded: 3, declared: 7 });
					await reconciledTo(7);

					clock.advance(60_000);
					await nextTurn();

					expect(flume.status().drift).toEqual([]);
				});

				it("parks a failing delivery after the maximum attempts the reconcile wrote once a period passes", async () => {
					const handler = new RecordingHandler();
					handler.shouldFail = true;
					flume.topic("orders");
					flume.on("orders", "charge", handler, attempts(5));
					await flume.start();
					await reconciledTo(2);
					clock.advance(60_000);
					await nextTurn();

					await flume.emit("orders", "one");
					await broker.idle();
					for (const delayMs of lowestRetryDelaysMs) {
						clock.advance(delayMs);
						await broker.idle();
					}

					expect({
						runs: handler.events.length,
						parked: probe.parkedCalls.map(({ cause, msg }) => [
							cause,
							msg.deliveryCount,
						]),
					}).toEqual({ runs: 2, parked: [["exhausted", 2]] });
				});

				it("keeps the drift it read until a full period has passed", async () => {
					await startedWith({ recorded: 3, declared: 7 });
					await reconciledTo(7);

					clock.advance(59_999);
					await nextTurn();

					expect(flume.status().drift).toEqual([
						maxAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});

				it("reports drift that appears while it runs once a period passes", async () => {
					await startedWith({ recorded: 7, declared: 7 });
					await reconciledTo(3);

					clock.advance(60_000);
					await nextTurn();

					expect(flume.status().drift).toEqual([
						maxAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});

				describe("when a periodic re-read cannot read one entry", () => {
					it("reports the entry and the broker's error", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(probe.topologyRereadFailures).toEqual([
							{
								topic: "orders",
								namespace: "billing",
								subscription: "charge",
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("keeps the drift it read for the entry", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(flume.status().drift).toEqual([
							maxAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});

					it("keeps the entry's subscription running", async () => {
						const health = await startedWith({ recorded: 3, declared: 7 });
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(health.state).toEqual({ status: "running" });
					});

					it("reports the topic's entry and the broker's error", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						await reconciledTo(7);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(probe.topologyRereadFailures).toEqual([
							{
								topic: "orders",
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("reads the other entries", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						await reconciledTo(7);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(flume.status().drift).toEqual([]);
					});

					it("drops the drift of the other entries once they read clean", async () => {
						await declaredEarlier((earlier) => {
							earlier.topic("orders");
							earlier.on(
								"orders",
								"charge",
								new RecordingHandler(),
								attempts(3),
							);
							earlier.on(
								"orders",
								"refund",
								new RecordingHandler(),
								attempts(3),
							);
						});
						flume.topic("orders");
						flume.on("orders", "charge", new RecordingHandler(), attempts(7));
						flume.on("orders", "refund", new RecordingHandler(), attempts(7));
						await flume.start();
						const reconciler = new Flume({
							namespace: "billing",
							broker: server.connect,
							probe: new FakeProbe(),
						});
						reconciler.topic("orders");
						reconciler.on(
							"orders",
							"charge",
							new RecordingHandler(),
							attempts(3),
						);
						reconciler.on(
							"orders",
							"refund",
							new RecordingHandler(),
							attempts(7),
						);
						await reconciler.declare({ reconcile: true });
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						clock.advance(60_000);
						await nextTurn();

						expect(flume.status().drift).toEqual([
							maxAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});
				});

				describe("when the broker refuses a periodic re-read of a subscription's entry for permission", () => {
					const refusal = new TopologyReadRefusedError(
						"permission",
						new Error("NOPERM"),
					);
					let charge: SubscriptionHealth;
					let refund: SubscriptionHealth;

					beforeEach(async () => {
						flume.topic("orders");
						charge = flume.on("orders", "charge", new RecordingHandler());
						refund = flume.on("orders", "refund", new RecordingHandler());
						await flume.start();
						broker.failEntryReadsWith(refusal, {
							topic: "orders",
							subscription: "charge",
						});

						clock.advance(60_000);
						await nextTurn();
					});

					it("ends that subscription with reason refused and the refusal", () => {
						expect(charge.state).toEqual({
							status: "terminal",
							reason: "refused",
							cause: refusal,
						});
					});

					it("leaves the other subscriptions running", () => {
						expect(refund.state).toEqual({ status: "running" });
					});

					it("reports no re-read failure for the refusal", () => {
						expect(probe.topologyRereadFailures).toEqual([]);
					});

					it("reports the end once, however many re-reads are refused after it", async () => {
						clock.advance(60_000);
						await nextTurn();
						clock.advance(60_000);
						await nextTurn();

						expect(probe.subscriptionEndings).toHaveLength(1);
					});

					it("stops the consumer of the subscription it ends", () => {
						expect(
							broker.isConsuming(
								billingSubscription({ topic: "orders", name: "charge" }),
							),
						).toBe(false);
					});
				});

				describe("when the broker refuses a re-read of the entry of a subscription that waits for its topic", () => {
					it("creates no position for it once its topic is declared", async () => {
						flume.on("orders", "charge", new RecordingHandler());
						await flume.start();
						broker.failEntryReadsWith(
							new TopologyReadRefusedError("permission"),
							{ topic: "orders", subscription: "charge" },
						);
						clock.advance(60_000);
						await nextTurn();
						broker.restoreEntryReads();
						await declaredByAnotherNamespace("orders");

						clock.advance(60_000);
						await nextTurn();

						expect(
							server.inspectPosition(
								billingSubscription({ topic: "orders", name: "charge" }),
							).kind,
						).toBe("absent");
					});
				});

				describe("when the broker refuses a periodic re-read of a topic's entry for permission", () => {
					const refusal = new TopologyReadRefusedError(
						"permission",
						new Error("NOPERM"),
					);
					let charge: SubscriptionHealth;
					let refund: SubscriptionHealth;
					let bill: SubscriptionHealth;

					beforeEach(async () => {
						flume.topic("orders");
						flume.topic("invoices");
						charge = flume.on("orders", "charge", new RecordingHandler());
						refund = flume.on("orders", "refund", new RecordingHandler());
						bill = flume.on("invoices", "bill", new RecordingHandler());
						await flume.start();
						broker.failEntryReadsWith(refusal, { topic: "orders" });

						clock.advance(60_000);
						await nextTurn();
					});

					it("ends every subscription on that topic", () => {
						expect([charge.state, refund.state]).toEqual([
							{ status: "terminal", reason: "refused", cause: refusal },
							{ status: "terminal", reason: "refused", cause: refusal },
						]);
					});

					it("leaves the subscriptions of other topics running", () => {
						expect(bill.state).toEqual({ status: "running" });
					});
				});

				describe("when a periodic re-read fails before it reads any entry", () => {
					it("reports the broker's error", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						broker.failDeclaresWith(new Error("connection reset"));

						clock.advance(60_000);
						await nextTurn();

						expect(probe.topologyRereadFailures).toEqual([
							{
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("keeps the drift it read", async () => {
						await startedWith({ recorded: 3, declared: 7 });
						broker.failDeclaresWith(new Error("connection reset"));

						clock.advance(60_000);
						await nextTurn();

						expect(flume.status().drift).toEqual([
							maxAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});
				});

				it("tells the probe of each drift once while it lasts", async () => {
					await startedWith({ recorded: 7, declared: 7 });
					await reconciledTo(3);

					clock.advance(60_000);
					await nextTurn();
					clock.advance(60_000);
					await nextTurn();

					expect(probe.topologyDrifts).toEqual([
						maxAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});
			});
		});

		async function declaredEarlier(
			subscriptions: readonly string[],
			delivery: DeliveryMode = DeliveryMode.Competing,
		): Promise<void> {
			const earlier = new Flume({
				namespace: "billing",
				broker: server.connect,
				probe: new FakeProbe(),
			});
			owners.push(earlier);
			earlier.topic("orders");
			for (const name of subscriptions)
				earlier.on("orders", name, new RecordingHandler(), { delivery });
			await earlier.start();
			await earlier.stop();
		}

		describe("when a resource an earlier instance declared was deleted", () => {
			const lost = {
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			} as const;

			it("ends a subscription whose position is gone as lost", async () => {
				await declaredEarlier(["charge"]);
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				const health = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(health.state).toEqual(lost);
			});

			it("leaves a lost position deleted", async () => {
				await declaredEarlier(["charge"]);
				const charge = billingSubscription({
					topic: "orders",
					name: "charge",
					handler: new RecordingHandler(),
				});
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(server.inspectPosition(charge)).toEqual({
					kind: "absent",
					lost: ["messages"],
				});
			});

			it("reports the lost subscription's end to the probe", async () => {
				await declaredEarlier(["charge"]);
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(probe.subscriptionEndings).toEqual([
					expect.objectContaining({
						topic: "orders",
						subscription: "charge",
						reason: "lost",
					}),
				]);
			});

			it("adds a gap of unknown size to the status of a subscription whose position is gone", async () => {
				await declaredEarlier(["charge"]);
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();
				await nextTurn();

				expect(flume.status().gaps).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						neverDelivered: { count: 0, bound: "exact" },
						removedWhilePending: { count: 0, bound: "exact" },
						unknown: { count: 1, bound: "unknown" },
						parkedExpired: { count: 0, bound: "exact" },
						parkedUnknown: { count: 0, bound: "unknown" },
					},
				]);
			});

			it("reports the lost subscription's gap of unknown size to the probe", async () => {
				await declaredEarlier(["charge"]);
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();
				await nextTurn();

				expect(probe.gapCalls).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						cause: "unknown",
						count: 1,
						bound: "unknown",
					},
				]);
			});

			describe("when the subscription's parking was deleted while no instance ran", () => {
				let health: SubscriptionHealth;

				beforeEach(async () => {
					await declaredEarlier(["charge"]);
					server.deleteParking(
						billingSubscription({
							topic: "orders",
							name: "charge",
							handler: new RecordingHandler(),
						}),
					);
					flume.topic("orders");
					health = flume.on("orders", "charge", new RecordingHandler());
				});

				it("ends the subscription as its parking lost", async () => {
					await flume.start();

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(ParkingLostError),
					});
				});

				it("adds an unknown count to the subscription's expired parked messages, and no gap", async () => {
					await flume.start();
					await nextTurn();

					expect(flume.status().gaps).toEqual([
						expect.objectContaining({
							subscription: "charge",
							unknown: { count: 0, bound: "unknown" },
							parkedUnknown: { count: 1, bound: "unknown" },
						}),
					]);
				});

				it("adds both a gap and an expired parked count when the position went with it", async () => {
					server.deletePosition(
						billingSubscription({
							topic: "orders",
							name: "charge",
							handler: new RecordingHandler(),
						}),
					);

					await flume.start();
					await nextTurn();

					expect(flume.status().gaps).toEqual([
						expect.objectContaining({
							subscription: "charge",
							unknown: { count: 1, bound: "unknown" },
							parkedUnknown: { count: 1, bound: "unknown" },
						}),
					]);
				});
			});

			describe("when a park finds the subscription's parking deleted", () => {
				beforeEach(async () => {
					flume.topic("orders");
					flume.on(
						"orders",
						"charge",
						{
							handle: async () => {
								throw new PermanentFailure("the order cannot be charged");
							},
						},
						{ retry: new RetryPolicy({ maxAttempts: 1 }) },
					);
					await flume.start();
					server.deleteParking(
						billingSubscription({
							topic: "orders",
							name: "charge",
							handler: new RecordingHandler(),
						}),
					);

					await flume.emit("orders", "one");
					await broker.idle();
					await nextTurn();
				});

				it("adds an unknown count to the subscription's expired parked messages, and no gap", () => {
					expect(flume.status().gaps).toEqual([
						expect.objectContaining({
							subscription: "charge",
							unknown: { count: 0, bound: "unknown" },
							parkedUnknown: { count: 1, bound: "unknown" },
						}),
					]);
				});

				it("reports that count to the probe as expired parked messages of unknown number", () => {
					expect({
						gaps: probe.gapCalls,
						expired: probe.parkedExpiredCalls,
					}).toEqual({
						gaps: [],
						expired: [
							{
								topic: "orders",
								namespace: "billing",
								subscription: "charge",
								count: 1,
								bound: "unknown",
							},
						],
					});
				});
			});

			it("starts the subscriptions whose resources survive", async () => {
				await declaredEarlier(["charge", "audit"]);
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("ends every subscription of a topic whose stream is gone as lost", async () => {
				await declaredEarlier(["charge", "audit"]);
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect([charge.state, audit.state]).toEqual([lost, lost]);
			});

			it("ends a subscription new to a lost topic as lost", async () => {
				await declaredEarlier([]);
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				const refund = flume.on("orders", "refund", new RecordingHandler());

				await flume.start();

				expect(refund.state).toEqual(lost);
			});

			it("ends a subscription new to a lost topic another namespace declared as lost", async () => {
				await declaredByAnotherNamespace("orders");
				server.deleteTopic(new Topic("orders"));
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(lost);
			});

			it("leaves a lost topic stream deleted", async () => {
				await declaredEarlier([]);
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");

				await flume.start();

				expect(server.inspectTopic(new Topic("orders"))).toEqual({
					kind: "absent",
				});
			});

			it("rejects an emit to a lost topic with reason lost", async () => {
				await declaredEarlier([]);
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				await flume.start();

				const rejection = await rejectionOf(flume.emit("orders", "payload"));

				expect(rejection).toEqual(
					expect.objectContaining({
						constructor: PublishRejectedError,
						reason: "lost",
					}),
				);
			});

			it("creates a broadcast subscription's missing position again", async () => {
				await declaredEarlier(["audit"], DeliveryMode.Broadcast);
				server.deletePosition(
					new Subscription({
						topic: new Topic("orders"),
						namespace: "billing",
						name: "audit",
						handler: new RecordingHandler(),
						retry: new RetryPolicy({ maxAttempts: 1 }),
						delivery: DeliveryMode.Broadcast,
					}),
				);
				flume.topic("orders");
				const audit = flume.on("orders", "audit", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});
		});

		describe("when an entry an earlier instance declared is retired", () => {
			const retired = { status: "terminal", reason: "retired" } as const;

			it("ends a subscription whose entry is retired as retired", async () => {
				await declaredEarlier(["charge"]);
				retireSubscription(server, "charge");
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(retired);
			});

			it("creates no position for a retired subscription", async () => {
				await declaredEarlier(["charge"]);
				retireSubscription(server, "charge");
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
				);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(
					server.inspectPosition(
						billingSubscription({
							topic: "orders",
							name: "charge",
							handler: new RecordingHandler(),
						}),
					),
				).toEqual({ kind: "absent", lost: ["messages"] });
			});

			it("starts the subscriptions whose entries are active", async () => {
				await declaredEarlier(["charge", "audit"]);
				retireSubscription(server, "charge");
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("ends every subscription of a retired topic as retired", async () => {
				await declaredEarlier(["charge", "audit"]);
				retireTopic(server, "orders");
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect([charge.state, audit.state]).toEqual([retired, retired]);
			});

			it("creates no stream for a retired topic", async () => {
				await declaredEarlier([]);
				retireTopic(server, "orders");
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");

				await flume.start();

				expect(server.inspectTopic(new Topic("orders"))).toEqual({
					kind: "absent",
				});
			});

			it("ends a subscription on a retired topic another namespace declared as retired", async () => {
				await declaredByAnotherNamespace("orders");
				retireTopic(server, "orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(retired);
			});

			describe("when another instance retires it while this one runs", () => {
				it("ends the retired subscription as retired at the next periodic re-read", async () => {
					flume.topic("orders");
					const charge = flume.on("orders", "charge", new RecordingHandler());
					const audit = flume.on("orders", "audit", new RecordingHandler());
					await flume.start();
					retireSubscription(server, "charge");

					clock.advance(60_000);
					await nextTurn();

					expect([charge.state, audit.state]).toEqual([
						retired,
						{ status: "running" },
					]);
				});

				it("reports the end once, however many re-reads follow", async () => {
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					retireSubscription(server, "charge");
					clock.advance(60_000);
					await nextTurn();

					clock.advance(60_000);
					await nextTurn();

					expect(probe.subscriptionEndings).toHaveLength(1);
				});

				it("adds no gap for the subscription it retires", async () => {
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					retireSubscription(server, "charge");

					clock.advance(60_000);
					await nextTurn();

					expect({
						gaps: probe.gapCalls,
						unknown: flume.status().gaps.map((gaps) => gaps.unknown.count),
					}).toEqual({ gaps: [], unknown: [] });
				});

				it("ends every subscription of a retired topic as retired at the next periodic re-read", async () => {
					flume.topic("orders");
					const charge = flume.on("orders", "charge", new RecordingHandler());
					const audit = flume.on("orders", "audit", new RecordingHandler());
					await flume.start();
					retireTopic(server, "orders");

					clock.advance(60_000);
					await nextTurn();

					expect([charge.state, audit.state]).toEqual([retired, retired]);
				});

				it("ends a subscription on a topic another namespace declared once that topic is retired", async () => {
					await declaredByAnotherNamespace("orders");
					const charge = flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					retireTopic(server, "orders");

					clock.advance(60_000);
					await nextTurn();

					expect(charge.state).toEqual(retired);
				});
			});
		});

		describe("when an entry an earlier instance declared cannot be acted on", () => {
			const invalid = { status: "terminal", reason: "invalid-record" } as const;
			const unsupported = {
				status: "terminal",
				reason: "unsupported-record-version",
			} as const;

			it("ends a subscription whose entry holds a value outside its bounds as an invalid record", async () => {
				await declaredEarlier(["charge"]);
				rewritten(server, subscriptionAddress("charge"), {
					settings: { maxAttempts: 21 },
				});
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(invalid);
			});

			it("ends a subscription whose entry is of a version it does not support as unsupported", async () => {
				await declaredEarlier(["charge"]);
				rewritten(server, subscriptionAddress("charge"), { version: 2 });
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(unsupported);
			});

			it("ends every subscription of a topic whose entry is invalid as an invalid record", async () => {
				await declaredEarlier(["charge", "audit"]);
				rewritten(server, topicAddress("orders"), {
					settings: { maxAgeMs: 1 },
				});
				flume.topic("orders");
				const charge = flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect([charge.state, audit.state]).toEqual([invalid, invalid]);
			});

			it("ends a subscription on a topic another namespace declared at a version it does not support as unsupported", async () => {
				await declaredByAnotherNamespace("orders");
				rewritten(server, topicAddress("orders"), { version: 2 });
				const charge = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(charge.state).toEqual(unsupported);
			});

			it("starts the subscriptions whose entries it can read", async () => {
				await declaredEarlier(["charge", "audit"]);
				rewritten(server, subscriptionAddress("charge"), { version: 2 });
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				const audit = flume.on("orders", "audit", new RecordingHandler());

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("leaves each entry as it was stored", async () => {
				await declaredEarlier(["charge"]);
				const topic = rewritten(server, topicAddress("orders"), { version: 2 });
				const charge = rewritten(server, subscriptionAddress("charge"), {
					settings: { leaseMs: 1 },
				});
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect([
					server.readEntry(topicAddress("orders")),
					server.readEntry(subscriptionAddress("charge")),
				]).toEqual([
					{ kind: "present", bytes: topic },
					{ kind: "present", bytes: charge },
				]);
			});
		});

		describe("when no namespace has declared a subscription's topic", () => {
			it("resolves with the subscription waiting in starting", async () => {
				const health = flume.on("orders", "charge", new RecordingHandler());

				await flume.start();

				expect(health.state).toEqual({ status: "starting" });
			});

			it("creates neither the subscription's position nor its entry", async () => {
				const handler = new RecordingHandler();
				flume.on("orders", "charge", handler);

				await flume.start();

				expect([
					broker.isConsuming(
						billingSubscription({ topic: "orders", name: "charge", handler }),
					),
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				]).toEqual([false, undefined]);
			});

			it("starts the subscription once the owner declares the topic and a period passes", async () => {
				const handler = new RecordingHandler();
				const health = flume.on("orders", "charge", handler);
				await flume.start();
				await declaredByAnotherNamespace("orders");

				clock.advance(60_000);
				await nextTurn();

				expect([
					health.state,
					broker.isConsuming(
						billingSubscription({ topic: "orders", name: "charge", handler }),
					),
				]).toEqual([{ status: "running" }, true]);
			});

			it("leaves the subscription waiting until a full period has passed", async () => {
				const handler = new RecordingHandler();
				const health = flume.on("orders", "charge", handler);
				await flume.start();
				await declaredByAnotherNamespace("orders");

				clock.advance(59_999);
				await nextTurn();

				expect(health.state).toEqual({ status: "starting" });
			});

			it("re-reads the topic's entry every period until the owner declares it", async () => {
				const health = flume.on("orders", "charge", new RecordingHandler());
				await flume.start();
				clock.advance(60_000);
				await nextTurn();
				await declaredByAnotherNamespace("orders");

				clock.advance(60_000);
				await nextTurn();

				expect(health.state).toEqual({ status: "running" });
			});

			it("leaves no re-read pending once stopped", async () => {
				flume.on("orders", "charge", new RecordingHandler());
				await flume.start();

				await flume.stop();

				expect(clock.pendingTimers).toBe(0);
			});

			describe("when a re-read of the waiting subscription fails", () => {
				it("reports the subscription, its topic and the broker's error", async () => {
					flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					broker.failEntryReadsWith(new Error("connection reset"), {
						topic: "orders",
					});

					clock.advance(60_000);
					await nextTurn();

					expect(probe.topologyRereadFailures).toEqual([
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							cause: {
								name: "Error",
								message: "connection reset",
								stack: expect.any(String),
							},
						},
						{
							topic: "orders",
							cause: {
								name: "Error",
								message: "connection reset",
								stack: expect.any(String),
							},
						},
					]);
				});

				it("keeps the subscription waiting", async () => {
					const health = flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					broker.failEntryReadsWith(new Error("connection reset"), {
						topic: "orders",
					});

					clock.advance(60_000);
					await nextTurn();

					expect(health.state).toEqual({ status: "starting" });
				});
			});

			describe("when the broker refuses a re-read of the waiting subscription for permission", () => {
				it("ends the subscription with reason refused and the refusal", async () => {
					const health = flume.on("orders", "charge", new RecordingHandler());
					await flume.start();
					const refusal = new TopologyReadRefusedError(
						"permission",
						new Error("NOPERM"),
					);
					broker.failEntryReadsWith(refusal, { topic: "orders" });

					clock.advance(60_000);
					await nextTurn();

					expect({
						failures: probe.topologyRereadFailures,
						state: health.state,
					}).toEqual({
						failures: [],
						state: { status: "terminal", reason: "refused", cause: refusal },
					});
				});
			});
		});

		describe("when another namespace has declared a subscription's topic", () => {
			beforeEach(() => declaredByAnotherNamespace("orders"));

			it("starts the subscription", async () => {
				const handler = new RecordingHandler();
				flume.on("orders", "charge", handler);

				await flume.start();

				expect(
					broker.isConsuming(
						billingSubscription({ topic: "orders", name: "charge", handler }),
					),
				).toBe(true);
			});
		});

		describe("when a subscription starts from what its topic retains", () => {
			const window = Retention.window({ maxAgeMs: 3_600_000 });
			const archive = billingSubscription({
				topic: "audit",
				name: "archive",
				handler: new RecordingHandler(),
			});

			async function auditOwner(
				retention: Retention,
				held: readonly string[] = [],
			): Promise<Flume> {
				const owner = new Flume({
					namespace: "audit",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(owner);
				owner.topic("audit", { retention });
				await owner.start();
				for (const payload of held) await owner.emit("audit", payload);

				return owner;
			}

			it("handles what a window topic held before the subscription's first declaration", async () => {
				await auditOwner(window, ["one", "two"]);
				const handler = new RecordingHandler();
				flume.on("audit", "archive", handler, { from: "retained" });

				await flume.start();
				await broker.idle();

				expect(handler.payloads()).toEqual(["one", "two"]);
			});

			describe("when the topic's record holds untilAcknowledged", () => {
				it("refuses the start naming from", async () => {
					await auditOwner(Retention.DEFAULT);
					flume.on("audit", "archive", new RecordingHandler(), {
						from: "retained",
					});

					expect(await rejectionOf(flume.start())).toEqual(
						anError(InvalidDeclarationError, { field: "from" }),
					);
				});

				it("creates no position for the subscription", async () => {
					await auditOwner(Retention.DEFAULT);
					flume.on("audit", "archive", new RecordingHandler(), {
						from: "retained",
					});

					await rejectionOf(flume.start());

					expect(server.inspectPosition(archive)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});

				it("refuses the start though the instance declares the topic as a window", async () => {
					const earlier = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});
					owners.push(earlier);
					earlier.topic("audit");
					await earlier.declare();
					flume.topic("audit", { retention: window });
					flume.on("audit", "archive", new RecordingHandler(), {
						from: "retained",
					});

					expect(await rejectionOf(flume.start())).toEqual(
						anError(InvalidDeclarationError, { field: "from" }),
					);
				});

				describe("when the owner declares the topic after the start", () => {
					it("ends the subscription as refused naming from", async () => {
						const archiving = flume.on(
							"audit",
							"archive",
							new RecordingHandler(),
							{ from: "retained" },
						);
						await flume.start();
						await auditOwner(Retention.DEFAULT);

						clock.advance(60_000);
						await nextTurn();

						expect(archiving.state).toEqual({
							status: "terminal",
							reason: "refused",
							cause: anError(InvalidDeclarationError, { field: "from" }),
						});
					});

					it("starts a subscription waiting on another topic", async () => {
						flume.on("audit", "archive", new RecordingHandler(), {
							from: "retained",
						});
						const charging = flume.on(
							"orders",
							"charge",
							new RecordingHandler(),
						);
						await flume.start();
						await auditOwner(Retention.DEFAULT);
						await declaredByAnotherNamespace("orders");

						clock.advance(60_000);
						await nextTurn();

						expect(charging.state).toEqual({ status: "running" });
					});
				});
			});

			describe("when the subscription was declared before", () => {
				it("recreates its position at new events", async () => {
					const owner = await auditOwner(window);
					const earlier = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});
					owners.push(earlier);
					earlier.on("audit", "archive", new RecordingHandler());
					await earlier.declare();
					server.deletePosition(archive);
					await owner.emit("audit", "before");
					flume.on("audit", "archive", new RecordingHandler(), {
						from: "retained",
					});
					await flume.declare({
						recreate: [{ topic: "audit", subscription: "archive" }],
					});
					const later = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});
					owners.push(later);
					const handler = new RecordingHandler();
					later.on("audit", "archive", handler, { from: "retained" });
					await later.start();

					await owner.emit("audit", "after");
					await server.broker(later.instanceId).idle();

					expect(handler.payloads()).toEqual(["after"]);
				});
			});
		});

		describe("when it verifies the declaration", () => {
			const notDeclared = {
				status: "terminal",
				reason: "not-declared",
			} as const;
			const charge = billingSubscription({
				topic: "orders",
				name: "charge",
				handler: new RecordingHandler(),
			});

			async function declaredByDeployStep(
				declare: (deploy: Flume) => void,
			): Promise<void> {
				const deploy = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(deploy);
				declare(deploy);
				await deploy.declare();
			}

			function ordersWithCharge(declaring: Flume): void {
				declaring.topic("orders");
				declaring.on("orders", "charge", new RecordingHandler());
			}

			it("starts the subscriptions a deploy step declared", async () => {
				await declaredByDeployStep(ordersWithCharge);
				flume.topic("orders");
				const health = flume.on("orders", "charge", new RecordingHandler());

				await flume.start({ declare: "verify" });

				expect(health.state).toEqual({ status: "running" });
			});

			describe("when the record holds a setting differently", () => {
				beforeEach(async () => {
					await declaredByDeployStep((deploy) => {
						deploy.topic("orders");
						deploy.on("orders", "charge", new RecordingHandler(), {
							retry: new RetryPolicy({ maxAttempts: 3 }),
						});
					});
					flume.on("orders", "charge", new RecordingHandler(), {
						retry: new RetryPolicy({ maxAttempts: 7 }),
					});

					await flume.start({ declare: "verify" });
				});

				it("reports it as drift", () => {
					expect(flume.status().drift).toEqual([
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							field: "maxAttempts",
							declared: 7,
							actual: 3,
						},
					]);
				});

				it("leaves it as it was stored", () => {
					expect(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					).toEqual(
						expect.objectContaining({
							settings: expect.objectContaining({ maxAttempts: 3 }),
						}),
					);
				});
			});

			describe("when a broadcast subscription's own position is missing", () => {
				const notify = new Subscription({
					topic: new Topic("orders"),
					namespace: "billing",
					name: "notify",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Broadcast,
				});
				let health: SubscriptionHealth;

				beforeEach(async () => {
					await declaredByDeployStep((deploy) => {
						deploy.topic("orders");
						deploy.on("orders", "notify", new RecordingHandler(), {
							delivery: DeliveryMode.Broadcast,
						});
					});
					server.deletePosition(notify);
					health = flume.on("orders", "notify", new RecordingHandler(), {
						delivery: DeliveryMode.Broadcast,
					});

					await flume.start({ declare: "verify" });
				});

				it("creates it", () => {
					expect(server.inspectPosition(notify).kind).toBe("present");
				});

				it("starts the subscription", () => {
					expect(health.state).toEqual({ status: "running" });
				});
			});

			describe("when nothing is declared", () => {
				it("ends each subscription as not declared", async () => {
					flume.topic("orders");
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual(notDeclared);
				});

				it("creates no topic, position or entry", async () => {
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect([
						server.inspectTopic(new Topic("orders")),
						server.inspectPosition(charge),
						server.topicEntry("orders"),
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					]).toEqual([
						{ kind: "absent" },
						{ kind: "absent", lost: ["messages"] },
						undefined,
						undefined,
					]);
				});

				it("reports the end to the probe", async () => {
					flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(probe.subscriptionEndings).toEqual([
						expect.objectContaining({
							topic: "orders",
							subscription: "charge",
							reason: "not-declared",
						}),
					]);
				});

				it("rejects an emit to its own topic as not declared", async () => {
					flume.topic("orders");
					await flume.start({ declare: "verify" });

					expect(await rejectionOf(flume.emit("orders", "payload"))).toEqual(
						anError(PublishRejectedError, { reason: "not-declared" }),
					);
				});
			});

			describe("when one topic is missing", () => {
				it("starts the subscriptions of the declared topics", async () => {
					await declaredByDeployStep(ordersWithCharge);
					flume.topic("orders");
					flume.topic("refunds");
					const charge = flume.on("orders", "charge", new RecordingHandler());
					flume.on("refunds", "refund", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(charge.state).toEqual({ status: "running" });
				});

				it("ends the subscriptions of the missing topic as not declared", async () => {
					await declaredByDeployStep(ordersWithCharge);
					flume.topic("orders");
					flume.topic("refunds");
					flume.on("orders", "charge", new RecordingHandler());
					const refund = flume.on("refunds", "refund", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(refund.state).toEqual(notDeclared);
				});
			});

			describe("when the topic is declared and the subscription is not", () => {
				beforeEach(() =>
					declaredByDeployStep((deploy) => deploy.topic("orders")),
				);

				it("ends the subscription as not declared", async () => {
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual(notDeclared);
				});

				it("creates no position for a subscription it ends as not declared", async () => {
					flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(server.inspectPosition(charge)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});
			});

			describe("when a declared position was deleted", () => {
				it("ends the subscription as lost", async () => {
					await declaredByDeployStep(ordersWithCharge);
					server.deletePosition(charge);
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					});
				});
			});

			describe("when a declared topic's stream was deleted", () => {
				it("ends its subscriptions as lost", async () => {
					await declaredByDeployStep(ordersWithCharge);
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					});
				});
			});

			describe("when the subscription's entry is retired", () => {
				it("ends the subscription as retired", async () => {
					await declaredByDeployStep(ordersWithCharge);
					retireSubscription(server, "charge");
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "retired",
					});
				});
			});

			describe("when the topic's entry is retired", () => {
				it("ends its subscriptions as retired", async () => {
					await declaredByDeployStep(ordersWithCharge);
					retireTopic(server, "orders");
					flume.topic("orders");
					const health = flume.on("orders", "charge", new RecordingHandler());

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "retired",
					});
				});
			});
		});

		it("refuses a second start", async () => {
			await flume.start();

			expect(await rejectionOf(flume.start())).toEqual(
				anError(FlumeAlreadyStartedError),
			);
		});

		it("refuses a start after a stop", async () => {
			await flume.stop();

			const starting = await rejectionOf(flume.start());

			expect(starting).toEqual(anError(FlumeStoppedError));
		});

		it("refuses every later start after a stop as stopped", async () => {
			await flume.stop();
			await rejectionOf(flume.start());

			const starting = await rejectionOf(flume.start());

			expect(starting).toEqual(anError(FlumeStoppedError));
		});

		it("leaves the broker unconnected when it refuses a start after a stop", async () => {
			await flume.stop();

			await rejectionOf(flume.start());

			expect(broker.connected).toBe(false);
		});

		it("refuses a topic declared after start", async () => {
			await flume.start();

			expect(() => flume.topic("order.shipped")).toThrow(
				RegistrationClosedError,
			);
		});

		it("refuses a subscription registered after start", async () => {
			await flume.start();

			expect(() =>
				flume.on("order.shipped", "notify", new RecordingHandler()),
			).toThrow(RegistrationClosedError);
		});

		it.each([
			["topic", (flume: Flume) => flume.topic("order.shipped")],
			[
				"subscription",
				(flume: Flume) =>
					flume.on("order.shipped", "notify", new RecordingHandler()),
			],
		])(
			"refuses a %s registered after a stop with no start",
			async (_, register) => {
				await flume.stop();

				expect(() => register(flume)).toThrow(RegistrationClosedError);
			},
		);

		describe("when the declaration fails", () => {
			const refused = new Error("declaration refused");

			beforeEach(() => broker.failDeclaresWith(refused));

			afterEach(() => broker.failClosesWith(undefined));

			it("rejects with the broker's error", async () => {
				const rejection = await rejectionOf(flume.start());

				expect(rejection).toEqual(refused);
			});

			it("closes the broker", async () => {
				await rejectionOf(flume.start());

				expect(broker.connected).toBe(false);
			});

			it("rejects naming both errors when closing the broker fails too", async () => {
				const closing = new Error("close failed");
				broker.failClosesWith(closing);

				expect(await rejectionOf(flume.start())).toEqual(
					anError(RollbackFailedError, {
						failure: refused,
						rollback: closing,
					}),
				);
			});

			it("rejects with the broker's error when the close is still going at the deadline", async () => {
				broker.holdCloses();
				const starting = rejectionOf(flume.start());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				expect(await starting).toEqual(refused);
			});

			it("ends a close still going at the deadline", async () => {
				broker.holdCloses();
				const starting = rejectionOf(flume.start());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				await starting;

				expect(broker.connected).toBe(false);
			});

			it("refuses a later start", async () => {
				await rejectionOf(flume.start());

				expect(await rejectionOf(flume.start())).toEqual(
					anError(FlumeAlreadyStartedError),
				);
			});
		});

		describe("when creating a subscription's position fails", () => {
			it("rejects with the broker's error", async () => {
				const refused = new Error("position refused");
				await declaredByAnotherNamespace("orders");
				server.failPositionCreatesWith(refused);
				flume.on("orders", "charge", new RecordingHandler());

				const rejection = await rejectionOf(flume.start());

				expect(rejection).toEqual(refused);
			});

			it("closes the broker", async () => {
				const refused = new Error("position refused");
				await declaredByAnotherNamespace("orders");
				server.failPositionCreatesWith(refused);
				flume.on("orders", "charge", new RecordingHandler());

				await rejectionOf(flume.start());

				expect(broker.connected).toBe(false);
			});
		});

		describe("when the server refuses a broadcast position for memory", () => {
			const memory = new TopologyWriteRefusedError("memory");

			async function startedOverMemory() {
				await declaredEarlier(["charge"]);
				const memoryFalls = server.failPositionCreatesWith(memory);
				const charge = flume.on("orders", "charge", new RecordingHandler());
				const refresh = flume.on(
					"orders",
					"refresh-cache",
					new RecordingHandler(),
					{ delivery: DeliveryMode.Broadcast },
				);

				await flume.start();

				return { charge, refresh, memoryFalls };
			}

			it("resolves with the broadcast subscription waiting in starting, and runs the others", async () => {
				const { charge, refresh } = await startedOverMemory();

				expect([charge.state, refresh.state]).toEqual([
					{ status: "running" },
					{ status: "starting" },
				]);
			});

			it("creates the position and runs the subscription at the first retry after memory falls", async () => {
				const { refresh, memoryFalls } = await startedOverMemory();
				clock.advance(0);
				await nextTurn();

				memoryFalls();
				clock.advance(0);
				await nextTurn();

				expect(refresh.state).toEqual({ status: "running" });
			});

			it("retries at the first reconnect delay, 125 ms at a mid-range draw", async () => {
				server = new FakeServer();
				flume = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					random: new FakeRandom(0.5),
					probe: new FakeProbe(),
				});
				const { refresh, memoryFalls } = await startedOverMemory();
				memoryFalls();

				clock.advance(124);
				await nextTurn();
				const early = refresh.state;
				clock.advance(1);
				await nextTurn();

				expect([early, refresh.state]).toEqual([
					{ status: "starting" },
					{ status: "running" },
				]);
			});

			it("keeps the subscription starting while the server refuses", async () => {
				const { refresh } = await startedOverMemory();

				for (let retry = 0; retry < 3; retry++) {
					clock.advance(10_000);
					await nextTurn();
				}

				expect(refresh.state).toEqual({ status: "starting" });
			});

			it("retries at the reconnect delay a position refused once its waiting topic is declared", async () => {
				const memoryFalls = server.failPositionCreatesWith(memory);
				const refresh = flume.on(
					"orders",
					"refresh-cache",
					new RecordingHandler(),
					{ delivery: DeliveryMode.Broadcast },
				);
				await flume.start();
				await declaredByAnotherNamespace("orders");
				clock.advance(DECLARATION_REREAD_PERIOD_MS);
				await nextTurn();

				memoryFalls();
				clock.advance(MAX_RECONNECT_DELAY_MS);
				await nextTurn();

				expect(refresh.state).toEqual({ status: "running" });
			});

			it("leaves no retry pending once stopped", async () => {
				await startedOverMemory();

				await flume.stop();

				expect(clock.pendingTimers).toBe(0);
			});

			it("rejects with the refusal when the refused position is a competing subscription's", async () => {
				await declaredByAnotherNamespace("orders");
				server.failPositionCreatesWith(memory);
				flume.on("orders", "charge", new RecordingHandler());

				const rejection = await rejectionOf(flume.start());

				expect(rejection).toBe(memory);
			});

			it("lets a declaration through, since it creates no broadcast position", async () => {
				await declaredByAnotherNamespace("orders");
				server.failPositionCreatesWith(memory);
				flume.on("orders", "refresh-cache", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});

				await flume.declare();

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh-cache",
					}),
				).toMatchObject({ state: "active" });
			});
		});

		it("leaves only its entry re-read pending once it starts", async () => {
			await flume.start();

			expect(clock.pendingTimers).toBe(1);
		});

		describe("when the broker never connects", () => {
			beforeEach(() => broker.holdConnects());

			it("rejects at its default deadline of 30 s", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(30_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 30_000,
					}),
				);
			});

			it("stops dialling the broker at its default deadline", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(30_000);

				await starting;

				expect(broker.dialling).toBe(false);
			});

			it("keeps its deadline pending until 30 s have passed", async () => {
				const starting = rejectionOf(flume.start());

				clock.advance(29_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 5_000 }));

				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, { deadlineMs: 5_000 }),
				);
			});

			it("rejects with the caller's reason when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("shutting down");
				const starting = rejectionOf(flume.start({ signal: caller.signal }));

				caller.abort(reason);

				expect(await starting).toEqual(reason);
			});

			it("stops dialling the broker when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("shutting down");
				const starting = rejectionOf(flume.start({ signal: caller.signal }));

				caller.abort(reason);

				await starting;

				expect(broker.dialling).toBe(false);
			});

			it("rejects at once when stopped", async () => {
				const starting = rejectionOf(flume.start());

				await flume.stop();

				expect(await starting).toEqual(anError(FlumeStoppedError));
			});

			it("stops dialling the broker when stopped", async () => {
				const starting = rejectionOf(flume.start());

				await flume.stop();

				await starting;

				expect(broker.dialling).toBe(false);
			});
		});

		describe("when the broker holds the declaration's replies", () => {
			it("keeps its deadline pending until 30 s have passed", async () => {
				flume.topic("orders");
				broker.holdTopology();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(29_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at its deadline", async () => {
				flume.topic("orders");
				broker.holdTopology();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(30_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its deadline", async () => {
				flume.topic("orders");
				broker.holdTopology();
				const starting = rejectionOf(flume.start());
				await nextTurn();

				clock.advance(30_000);

				await starting;

				expect(broker.connected).toBe(false);
			});
		});

		describe("when the broker holds a subscription's consumer preparation", () => {
			let charge: SubscriptionHealth;

			beforeEach(() => {
				flume.topic("orders");
				charge = flume.on("orders", "charge", new RecordingHandler());
				broker.holdPrepares((held) => held.name === "charge");
			});

			it.each([
				{ deadlineMs: 1_000, reserveBeginsAtMs: 500 },
				{ deadlineMs: 1_001, reserveBeginsAtMs: 501 },
				{ deadlineMs: 30_000, reserveBeginsAtMs: 29_000 },
			])(
				"keeps preparing for $reserveBeginsAtMs ms of a $deadlineMs ms deadline",
				async ({ deadlineMs, reserveBeginsAtMs }) => {
					const starting = rejectionOf(flume.start({ deadlineMs }));
					await nextTurn();

					clock.advance(reserveBeginsAtMs - 1);

					expect(await settlesWithinATurn(starting)).toBe(false);
				},
			);

			it.each([
				{ deadlineMs: 1_000, reserveBeginsAtMs: 500 },
				{ deadlineMs: 1_001, reserveBeginsAtMs: 501 },
				{ deadlineMs: 30_000, reserveBeginsAtMs: 29_000 },
			])(
				"rejects with its deadline when the rollback reserve of a $deadlineMs ms deadline begins",
				async ({ deadlineMs, reserveBeginsAtMs }) => {
					const starting = rejectionOf(flume.start({ deadlineMs }));
					await nextTurn();

					clock.advance(reserveBeginsAtMs);

					expect(await starting).toEqual(
						anError(DeadlineExceededError, { operation: "start", deadlineMs }),
					);
				},
			);

			it("leaves the subscription stopped once its rollback reserve begins", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(500);

				await starting;

				expect(charge.state).toEqual({ status: "stopped" });
			});

			it("closes the broker once its rollback reserve begins", async () => {
				const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(500);

				await starting;

				expect(broker.connected).toBe(false);
			});

			it("ends the start as stopped when stopped", async () => {
				const starting = rejectionOf(flume.start());
				await nextTurn();

				await flume.stop();

				expect(await starting).toEqual(anError(FlumeStoppedError));
			});

			it("closes the broker when stopped", async () => {
				const starting = rejectionOf(flume.start());
				await nextTurn();

				await flume.stop();

				await starting;

				expect(broker.connected).toBe(false);
			});
		});

		describe("when its rollback reserve begins with a broadcast consumer prepared", () => {
			let starting: Promise<unknown>;

			beforeEach(async () => {
				flume.topic("orders");
				flume.on("orders", "notify", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});
				flume.on("orders", "charge", new RecordingHandler());
				broker.holdPrepares((held) => held.name === "charge");
				starting = rejectionOf(flume.start({ deadlineMs: 5_000 }));
				await nextTurn();
			});

			it("rejects with its deadline", async () => {
				clock.advance(4_000);

				expect(await starting).toEqual(
					anError(DeadlineExceededError, {
						operation: "start",
						deadlineMs: 5_000,
					}),
				);
			});

			it("deletes the prepared consumer's position before it closes the broker", async () => {
				clock.advance(4_000);

				await starting;

				expect(server.instancePositions(new Topic("orders"), 0)).toEqual([]);
			});
		});

		describe("when its rollback waits on a consumer stop that never answers", () => {
			let rollingBack: FakeBroker;
			let starting: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding();
				rollingBack = failed.broker;
				rollingBack.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				rollingBack.holdConsumerStops();
				starting = rejectionOf(failed.instance.start({ deadlineMs: 5_000 }));
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(5_000);
				await starting;
			});

			it("keeps waiting on the rollback until its deadline", async () => {
				clock.advance(4_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("rejects at its deadline, naming the failure and the rollback it left", async () => {
				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(WorkerRollbackFailedError, {
						failure: permissionRefused,
						rollback: anError(DeadlineExceededError, {
							operation: "start",
							deadlineMs: 5_000,
						}),
					}),
				);
			});

			it("closes the broker at its deadline", async () => {
				clock.advance(5_000);

				await starting;

				expect(rollingBack.connected).toBe(false);
			});
		});

		describe("when its caller aborts while a consumer stop never answers", () => {
			const cancelled = new Error("deploy cancelled");
			let abandoned: FakeBroker;
			let starting: Promise<unknown>;

			beforeEach(async () => {
				const caller = new AbortController();
				const failed = chargingAndRefunding();
				abandoned = failed.broker;
				abandoned.holdPrepares((sub) => sub.name === "refund");
				abandoned.holdConsumerStops();
				starting = rejectionOf(
					failed.instance.start({ deadlineMs: 5_000, signal: caller.signal }),
				);
				await nextTurn();
				caller.abort(cancelled);
			});

			afterEach(async () => {
				clock.advance(5_000);
				await starting;
			});

			it("keeps the broker open for the rollback until its deadline", async () => {
				clock.advance(4_999);

				expect([
					await settlesWithinATurn(starting),
					abandoned.connected,
				]).toEqual([false, true]);
			});

			it("rejects at its deadline, naming the abort and the rollback it left", async () => {
				clock.advance(5_000);

				expect(await starting).toEqual(
					anError(WorkerRollbackFailedError, {
						failure: cancelled,
						rollback: anError(DeadlineExceededError, {
							operation: "start",
							deadlineMs: 5_000,
						}),
					}),
				);
			});
		});

		describe("when a stop overtakes its rollback", () => {
			let overtaken: FakeBroker;
			let starting: Promise<unknown>;
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding({ stopDeadlineMs: 10_000 });
				overtaken = failed.broker;
				overtaken.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				overtaken.holdConsumerStops();
				starting = rejectionOf(failed.instance.start({ deadlineMs: 5_000 }));
				await nextTurn();
				stopping = rejectionOf(failed.instance.stop());
			});

			afterEach(async () => {
				clock.advance(10_000);
				await Promise.all([starting, stopping]);
			});

			it("keeps the start rolling back until its deadline", async () => {
				clock.advance(4_999);

				expect(await settlesWithinATurn(starting)).toBe(false);
			});

			it("leaves the broker open when the start rejects at its deadline", async () => {
				clock.advance(5_000);

				await starting;

				expect(overtaken.connected).toBe(true);
			});

			it("keeps the broker open until the stop's deadline", async () => {
				clock.advance(5_000);
				await starting;

				clock.advance(4_999);

				expect([
					await settlesWithinATurn(stopping),
					overtaken.connected,
				]).toEqual([false, true]);
			});

			it("closes the broker at the stop's deadline", async () => {
				clock.advance(5_000);
				await starting;

				clock.advance(5_000);

				await stopping;

				expect(overtaken.connected).toBe(false);
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(await rejectionOf(flume.start({ deadlineMs }))).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "start.deadlineMs",
						}),
					);
				},
			);

			it("still starts afterwards", async () => {
				await rejectionOf(flume.start({ deadlineMs: 0 }));

				await flume.start();

				expect(broker.connected).toBe(true);
			});
		});

		describe("when stopped before it finishes", () => {
			it("ends the start as stopped", async () => {
				const starting = rejectionOf(flume.start());

				await flume.stop();

				expect(await starting).toEqual(anError(FlumeStoppedError));
			});

			it("closes the broker", async () => {
				const starting = rejectionOf(flume.start());

				await flume.stop();

				await starting;

				expect(broker.connected).toBe(false);
			});
		});
	});

	describe("declare", () => {
		it("writes each declared topic's entry at the server time", async () => {
			flume.topic("orders");

			await flume.declare();

			expect(server.topicEntry("orders")).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: DEFAULT_RETENTION_AGE_MS,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it.each([
			["declares", {}],
			["reconciles", { reconcile: true }],
		])(
			"writes a broadcast subscription's entry when it %s, and creates no position for an instance that never reads it",
			async (_, options) => {
				const refreshCache = new Subscription({
					topic: new Topic("orders"),
					namespace: "billing",
					name: "refresh-cache",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Broadcast,
				});
				flume.topic("orders");
				flume.on("orders", "refresh-cache", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});

				await flume.declare(options);

				expect({
					entry: server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh-cache",
					}),
					position: server.inspectPosition(refreshCache).kind,
				}).toEqual({
					entry: expect.objectContaining({ state: "active" }),
					position: "absent",
				});
			},
		);

		it("closes the broker once declared", async () => {
			flume.topic("orders");

			await flume.declare();

			expect(flume.status().connected).toBe(false);
		});

		it("lets a later start run", async () => {
			flume.topic("orders");
			await flume.declare();

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("runs again once the first declare has finished", async () => {
			flume.topic("orders");
			await flume.declare();
			rewritten(server, topicAddress("orders"), {
				settings: { maxAgeMs: 3_600_000 },
			});

			await flume.declare({ reconcile: true });

			expect(server.topicEntry("orders")).toMatchObject({
				settings: { maxAgeMs: DEFAULT_RETENTION_AGE_MS },
			});
		});

		it("runs again after a declare that failed", async () => {
			flume.topic("orders");
			broker.failDeclaresWith(new Error("declaration refused"));
			await rejectionOf(flume.declare());
			broker.failDeclaresWith(undefined);

			await flume.declare();

			expect(server.topicEntry("orders")).toMatchObject({ state: "active" });
		});

		it("is refused once started", async () => {
			await flume.start();

			expect(await rejectionOf(flume.declare())).toBeInstanceOf(
				FlumeAlreadyStartedError,
			);
		});

		it.each([
			["topic", (flume: Flume) => flume.topic("orders")],
			[
				"subscription",
				(flume: Flume) => flume.on("orders", "charge", new RecordingHandler()),
			],
		])("refuses a %s registered once it is called", async (_, register) => {
			const declaring = flume.declare();

			expect(() => register(flume)).toThrow(RegistrationClosedError);
			await declaring;
		});

		describe("while a declare runs", () => {
			beforeEach(() => broker.holdConnects());

			it.each([
				["declare", (flume: Flume) => flume.declare()],
				["retire", (flume: Flume) => flume.retire([{ topic: "orders" }])],
				["start", (flume: Flume) => flume.start()],
			])("refuses a %s as busy", async (_, call) => {
				const declaring = rejectionOf(flume.declare());

				const refusal = await rejectionOf(call(flume));

				expect(refusal).toEqual(anError(FlumeBusyError));
				await flume.stop();
				await declaring;
			});
		});

		describe("when a target cannot be declared", () => {
			const charge = billingSubscription({
				topic: "orders",
				name: "charge",
				handler: new RecordingHandler(),
			});

			async function declaredEarlier(): Promise<void> {
				const earlier = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
				});
				earlier.topic("orders");
				earlier.on("orders", "charge", new RecordingHandler());
				await earlier.declare();
			}

			it("rejects naming a subscription whose position is gone as lost", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("declares every other target before it rejects", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				flume.on("orders", "refund", new RecordingHandler());

				await rejectionOf(flume.declare());

				expect(
					server.inspectPosition(
						billingSubscription({
							topic: "orders",
							name: "refund",
							handler: new RecordingHandler(),
						}),
					).kind,
				).toBe("present");
			});

			it("rejects naming a retired subscription as retired", async () => {
				await declaredEarlier();
				retireSubscription(server, "charge");
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "retired" },
						],
					}),
				);
			});

			it("rejects naming a subscription whose topic no namespace has declared as not declared", async () => {
				flume.on("payments", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "payments",
								subscription: "charge",
								reason: "not-declared",
							},
						],
					}),
				);
			});

			it("rejects naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await declaredEarlier();
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "lost" },
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("reports the drift it found before it rejects", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				rewritten(server, topicAddress("orders"), {
					settings: { maxAgeMs: 3_600_000 },
				});
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await rejectionOf(flume.declare());

				expect(flume.status().drift).toEqual([
					expect.objectContaining({ topic: "orders", field: "maxAgeMs" }),
				]);
			});

			it("rejects a reconcile naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await declaredEarlier();
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "lost" },
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("rejects a reconcile naming a subscription whose position is gone as lost, leaving its entry as it was", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				const names = { topic: "orders", namespace: "billing", name: "charge" };
				const recorded = server.subscriptionEntry(names);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler(), {
					retry: new RetryPolicy({ maxAttempts: 8 }),
				});

				const failure = await rejectionOf(flume.declare({ reconcile: true }));

				expect({ failure, entry: server.subscriptionEntry(names) }).toEqual({
					failure: anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
					entry: recorded,
				});
			});

			it("rejects a reconcile naming a topic whose entry it cannot decode, and reconciles the others", async () => {
				await declaredEarlier();
				rewritten(server, topicAddress("orders"), { version: 0 });
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				flume.topic("invoices");

				const failure = await rejectionOf(flume.declare({ reconcile: true }));

				expect({
					failure,
					invoices: server.inspectTopic(new Topic("invoices")).kind,
				}).toEqual({
					failure: anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "invalid-record" },
							{
								topic: "orders",
								subscription: "charge",
								reason: "invalid-record",
							},
						],
					}),
					invoices: "present",
				});
			});

			it("rejects a reconcile naming a first subscription on another namespace's topic whose entry it cannot decode", async () => {
				await declaredEarlier();
				rewritten(server, topicAddress("orders"), { version: 0 });
				flume.on("orders", "refund", new RecordingHandler());

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "orders",
								subscription: "refund",
								reason: "invalid-record",
							},
						],
					}),
				);
			});

			it("rejects a reconcile naming a subscription it cannot create", async () => {
				flume.on("payments", "charge", new RecordingHandler());

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "payments",
								subscription: "charge",
								reason: "not-declared",
							},
						],
					}),
				);
			});
		});

		describe("with reconcile", () => {
			const hourly = Retention.untilAcknowledged({ maxAgeMs: 3_600_000 });
			const daily = Retention.untilAcknowledged({ maxAgeMs: 86_400_000 });
			const orders = new Topic("orders");

			function capped(maxEntries: number): Retention {
				return Retention.window({ maxAgeMs: 3_600_000, maxEntries });
			}

			async function declaredEarlier(
				declare: (earlier: Flume) => void,
				namespace = "billing",
			): Promise<Flume> {
				const earlier = new Flume({
					namespace,
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
				});
				owners.push(earlier);
				declare(earlier);
				await earlier.start();
				return earlier;
			}

			it("writes an owned topic's changed settings to its entry, keeping its owner and first declaration time", async () => {
				await declaredEarlier((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				clock.advance(1_000);
				flume.topic("orders", { retention: daily });

				await flume.declare({ reconcile: true });

				expect(server.topicEntry("orders")).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: startedAt.getTime(),
					state: "active",
					settings: {
						strategy: "untilAcknowledged",
						maxAgeMs: 86_400_000,
						deduplicationWindowMs: 120_000,
					},
				});
			});

			it("writes a subscription's changed maximum attempts to its entry, keeping its first declaration time", async () => {
				await declaredEarlier((earlier) => {
					earlier.topic("orders");
					earlier.on("orders", "charge", new RecordingHandler());
				});
				clock.advance(1_000);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler(), {
					retry: new RetryPolicy({ maxAttempts: 8 }),
				});

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: startedAt.getTime(),
					state: "active",
					settings: {
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 8,
						parkingAgeMs: DEFAULT_PARKING_AGE_MS,
					},
				});
			});

			it("changes the limits the broker holds for an owned topic in place", async () => {
				await declaredEarlier((earlier) =>
					earlier.topic("orders", { retention: capped(1) }),
				);
				server.append(orders, new Uint8Array([1]), 0);
				flume.topic("orders", { retention: capped(2) });

				await flume.declare({ reconcile: true });

				expect(server.isFull(orders, new Uint8Array([2]))).toBe(false);
			});

			it("changes the settings the broker holds for a subscription's position in place", async () => {
				await declaredEarlier((earlier) => {
					earlier.topic("orders");
					earlier.on("orders", "charge", new RecordingHandler());
				});
				const charge = billingSubscription({ topic: "orders", name: "charge" });
				server.seedPosition(charge, [
					{ field: "ack_wait", declared: 60_000, actual: 30_000 },
				]);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.declare({ reconcile: true });

				expect(server.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [{ field: "ack_wait", declared: 60_000, actual: 60_000 }],
				});
			});

			it("writes a broadcast subscription's changed settings to its entry, which has no position in a deploy step", async () => {
				const earlier = await declaredEarlier((earlier) => {
					earlier.topic("orders");
					earlier.on("orders", "refresh", new RecordingHandler(), {
						delivery: DeliveryMode.Broadcast,
					});
				});
				await earlier.stop();
				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "refresh",
					}),
				);
				flume.topic("orders");
				flume.on("orders", "refresh", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
					retry: new RetryPolicy({ maxAttempts: 8 }),
				});

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh",
					}),
				).toMatchObject({ settings: { maxAttempts: 8 } });
			});

			it("declares a registered subscription that has no entry yet", async () => {
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toMatchObject({ settings: { maxAttempts: 5 } });
			});

			describe("when another writer wins its first write", () => {
				it("writes the declared settings on a later attempt", async () => {
					await declaredEarlier((earlier) =>
						earlier.topic("orders", { retention: hourly }),
					);
					server.loseNextEntryReplacement();
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.topicEntry("orders")).toMatchObject({
						settings: {
							strategy: "untilAcknowledged",
							maxAgeMs: 86_400_000,
							deduplicationWindowMs: 120_000,
						},
					});
				});
			});

			describe("when a topic's strategy changes", () => {
				const hourlyWindow = Retention.window({ maxAgeMs: 3_600_000 });

				it("refuses the reconcile with a topology mismatch naming the strategy", async () => {
					await declaredEarlier((earlier) =>
						earlier.topic("orders", { retention: hourly }),
					);
					flume.topic("orders", { retention: hourlyWindow });

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "strategy" });
				});

				it("writes no entry of the declaration", async () => {
					await declaredEarlier((earlier) => {
						earlier.topic("invoices", { retention: hourly });
						earlier.topic("orders", { retention: hourly });
					});
					const invoices = server.topicEntry("invoices");
					flume.topic("invoices", { retention: daily });
					flume.topic("orders", { retention: hourlyWindow });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.topicEntry("invoices")).toEqual(invoices);
				});
			});

			describe("when a subscription's delivery changes", () => {
				it("refuses the reconcile with a topology mismatch naming the delivery", async () => {
					await declaredEarlier((earlier) => {
						earlier.topic("orders");
						earlier.on("orders", "charge", new RecordingHandler());
					});
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler(), {
						delivery: DeliveryMode.Broadcast,
					});

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "delivery" });
				});

				it("writes no entry of the declaration", async () => {
					await declaredEarlier((earlier) => {
						earlier.topic("orders");
						earlier.on("orders", "audit", new RecordingHandler());
						earlier.on("orders", "charge", new RecordingHandler());
					});
					const audit = server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "audit",
					});
					flume.topic("orders");
					flume.on("orders", "audit", new RecordingHandler(), {
						retry: new RetryPolicy({ maxAttempts: 8 }),
					});
					flume.on("orders", "charge", new RecordingHandler(), {
						delivery: DeliveryMode.Broadcast,
					});

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "audit",
						}),
					).toEqual(audit);
				});
			});

			describe("when another namespace owns the topic", () => {
				it("leaves its entry as it is", async () => {
					await declaredEarlier(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						"shipping",
					);
					const orders = server.topicEntry("orders");
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.topicEntry("orders")).toEqual(orders);
				});

				it("leaves the limits the broker holds for it as they are", async () => {
					await declaredEarlier(
						(earlier) => earlier.topic("orders", { retention: capped(1) }),
						"shipping",
					);
					server.append(orders, new Uint8Array([1]), 0);
					flume.topic("orders", { retention: capped(2) });

					await flume.declare({ reconcile: true });

					expect(server.isFull(orders, new Uint8Array([2]))).toBe(true);
				});

				it("reports each setting its entry holds differently as drift", async () => {
					await declaredEarlier(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						"shipping",
					);
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(flume.status().drift).toEqual([
						{
							topic: "orders",
							field: "maxAgeMs",
							declared: 86_400_000,
							actual: 3_600_000,
						},
					]);
				});
			});
		});

		describe("with recreate", () => {
			const charge = billingSubscription({
				topic: "orders",
				name: "charge",
				handler: new RecordingHandler(),
			});

			async function declaredEarlier(): Promise<void> {
				const earlier = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(earlier);
				earlier.topic("orders");
				earlier.on("orders", "charge", new RecordingHandler());
				await earlier.declare();
			}

			it("creates a named subscription's lost position", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(server.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [],
				});
			});

			it("lets a later start run the recreated subscription", async () => {
				await declaredEarlier();
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(later);
				later.topic("orders");
				const health = later.on("orders", "charge", new RecordingHandler());

				await later.start();

				expect(health.state.status).toBe("running");
			});

			it("writes a retired subscription's entry active again", async () => {
				await declaredEarlier();
				retireSubscription(server, "charge");
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toEqual(
					expect.objectContaining({
						declaredAt: startedAt.getTime(),
						state: "active",
					}),
				);
			});

			it("lets a later start run a recreated retired subscription", async () => {
				await declaredEarlier();
				retireSubscription(server, "charge");
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on("orders", "charge", new RecordingHandler());
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(later);
				later.topic("orders");
				const health = later.on("orders", "charge", new RecordingHandler());

				await later.start();

				expect(health.state.status).toBe("running");
			});

			describe("when another writer changes a retired entry first", () => {
				it("refuses naming the subscription retired", async () => {
					await declaredEarlier();
					retireSubscription(server, "charge");
					server.deletePosition(charge);
					server.loseNextEntryReplacement();
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					const refusal = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(refusal).toEqual(
						anError(DeclarationIncompleteError, {
							targets: [
								{ topic: "orders", subscription: "charge", reason: "retired" },
							],
						}),
					);
				});

				it("creates no position while the entry stays retired", async () => {
					await declaredEarlier();
					retireSubscription(server, "charge");
					server.deletePosition(charge);
					server.loseNextEntryReplacement();
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.inspectPosition(charge)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});
			});

			describe("when it names a topic", () => {
				const orders = new Topic("orders");

				it("creates the topic's lost stream", async () => {
					await declaredEarlier();
					server.deleteTopic(orders);
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.inspectTopic(orders)).toEqual({
						kind: "present",
						settings: [],
					});
				});

				it("lets a later start run a subscription recreated beside it", async () => {
					await declaredEarlier();
					server.deleteTopic(orders);
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());
					await flume.declare({
						recreate: [
							{ topic: "orders" },
							{ topic: "orders", subscription: "charge" },
						],
					});
					const later = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});
					owners.push(later);
					later.topic("orders");
					const health = later.on("orders", "charge", new RecordingHandler());

					await later.start();

					expect(health.state.status).toBe("running");
				});

				it("writes a retired topic's entry active again", async () => {
					await declaredEarlier();
					retireTopic(server, "orders");
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.topicEntry("orders")).toEqual(
						expect.objectContaining({
							declaredAt: startedAt.getTime(),
							state: "active",
						}),
					);
				});

				describe("when another namespace owns the topic", () => {
					it("refuses naming recreate", async () => {
						await declaredByAnotherNamespace("orders");
						server.deleteTopic(orders);
						flume.topic("orders");

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(InvalidDeclarationError, { field: "recreate" }),
						);
					});

					it("creates no stream when it refuses", async () => {
						await declaredByAnotherNamespace("orders");
						server.deleteTopic(orders);
						flume.topic("orders");

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.inspectTopic(orders)).toEqual({ kind: "absent" });
					});
				});

				describe("when its recorded strategy differs from the declared one", () => {
					it("refuses with a topology mismatch naming the strategy", async () => {
						await declaredEarlier();
						server.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(TopologyMismatchError, { field: "strategy" }),
						);
					});

					it("creates no stream when the strategy differs", async () => {
						await declaredEarlier();
						server.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.inspectTopic(orders)).toEqual({ kind: "absent" });
					});
				});

				describe("when the topic's entry cannot be read", () => {
					it("names the topic with the entry's reason", async () => {
						await declaredEarlier();
						rewritten(server, topicAddress("orders"), { version: 99 });
						flume.topic("orders");

						const refusal = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(refusal).toEqual(
							anError(DeclarationIncompleteError, {
								targets: [
									{ topic: "orders", reason: "unsupported-record-version" },
								],
							}),
						);
					});
				});

				describe("when this instance did not declare the topic", () => {
					it("refuses naming recreate", async () => {
						flume.topic("invoices");

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(InvalidDeclarationError, { field: "recreate" }),
						);
					});
				});
			});

			describe("when it names only a subscription of a lost topic", () => {
				it("names the topic and the subscription as lost", async () => {
					await declaredEarlier();
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					const refusal = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(refusal).toEqual(
						anError(DeclarationIncompleteError, {
							targets: [
								{ topic: "orders", reason: "lost" },
								{ topic: "orders", subscription: "charge", reason: "lost" },
							],
						}),
					);
				});

				it("leaves the topic's stream missing", async () => {
					await declaredEarlier();
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.inspectTopic(new Topic("orders"))).toEqual({
						kind: "absent",
					});
				});
			});

			describe("when it names a subscription this instance did not register", () => {
				it("refuses naming recreate", async () => {
					flume.topic("orders");

					const failure = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "recreate" }),
					);
				});

				it("declares nothing", async () => {
					flume.topic("orders");

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.topicEntry("orders")).toBeUndefined();
				});
			});

			describe("when it runs with reconcile", () => {
				it("refuses naming recreate", async () => {
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					const failure = await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "recreate" }),
					);
				});

				it("declares nothing", async () => {
					flume.topic("orders");
					flume.on("orders", "charge", new RecordingHandler());

					await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.topicEntry("orders")).toBeUndefined();
				});
			});
		});

		describe("when the broker holds its replies", () => {
			beforeEach(() => {
				flume.topic("orders");
				broker.holdTopology();
			});

			it("rejects at its default deadline of 30 s", async () => {
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, {
						operation: "declare",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its default deadline", async () => {
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				await declaring;

				expect(broker.connected).toBe(false);
			});

			it("keeps its deadline pending until 30 s have passed", async () => {
				const declaring = rejectionOf(flume.declare());

				clock.advance(29_999);

				expect(await settlesWithinATurn(declaring)).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const declaring = rejectionOf(flume.declare({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(1_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, {
						operation: "declare",
						deadlineMs: 1_000,
					}),
				);
			});

			it("rejects with the caller's reason when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const declaring = rejectionOf(flume.declare({ signal: caller.signal }));
				await nextTurn();

				caller.abort(reason);

				expect(await declaring).toEqual(reason);
			});

			it("closes the broker when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const declaring = rejectionOf(flume.declare({ signal: caller.signal }));
				await nextTurn();

				caller.abort(reason);

				await declaring;

				expect(broker.connected).toBe(false);
			});

			it("rejects with the deadline's error when the close it forces ends incomplete", async () => {
				broker.holdCloses();
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, { operation: "declare" }),
				);
			});
		});

		describe("when the declaration fails and closing the broker fails too", () => {
			const refused = new Error("declaration refused");
			const closing = new Error("close failed");

			afterEach(() => broker.failClosesWith(undefined));

			it("rejects naming both errors", async () => {
				flume.topic("orders");
				broker.failDeclaresWith(refused);
				broker.failClosesWith(closing);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(RollbackFailedError, { failure: refused, rollback: closing }),
				);
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(await rejectionOf(flume.declare({ deadlineMs }))).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "declare.deadlineMs",
						}),
					);
				},
			);
		});
	});

	describe("while running", () => {
		it("shows the memory use the broker last read in its status", async () => {
			broker.memory = { usedBytes: 250, maxBytes: 1_000 };

			await flume.start();

			expect(flume.status().memory).toEqual({
				usedBytes: 250,
				maxBytes: 1_000,
			});
		});

		it("shows the memory use as a value the host cannot change", async () => {
			broker.memory = { usedBytes: 250, maxBytes: 1_000 };

			await flume.start();

			expect(Object.isFrozen(flume.status().memory)).toBe(true);
		});

		it("reports a read of a subscription that fails, and leaves the subscription running", async () => {
			flume.topic("orders");
			const charge = flume.on("orders", "charge", new RecordingHandler());
			await flume.start();

			broker.failReads(
				(sub) => sub.name === "charge",
				new Error("LOADING the dataset is loading"),
			);

			expect([probe.readFailedCalls, charge.state]).toEqual([
				[
					{
						sub: {
							topic: "orders",
							namespace: "billing",
							name: "charge",
							delivery: DeliveryMode.Competing,
						},
						error: {
							name: "Error",
							message: "LOADING the dataset is loading",
							stack: expect.any(String),
						},
					},
				],
				{ status: "running" },
			]);
		});

		it("reports a read the broker refuses to end while the subscription stops", async () => {
			flume.topic("orders");
			flume.on("orders", "charge", new RecordingHandler());
			await flume.start();
			broker.refuseReadEndsWith(new Error("NOPERM CLIENT UNBLOCK"));

			await flume.stop();

			expect(probe.readFailedCalls.map((call) => call.error)).toEqual([
				{
					name: "Error",
					message: "NOPERM CLIENT UNBLOCK",
					stack: expect.any(String),
				},
			]);
		});

		it("ends a subscription whose position is deleted as lost while its entry is active", async () => {
			flume.topic("orders");
			const charge = flume.on("orders", "charge", new RecordingHandler());
			await flume.start();

			server.deletePosition(
				billingSubscription({
					topic: "orders",
					name: "charge",
					handler: new RecordingHandler(),
				}),
			);

			expect(await charge.terminal).toEqual(
				expect.objectContaining({
					reason: "lost",
					cause: expect.any(TopologyLostError),
				}),
			);
		});

		it("ends a subscription whose position a retire deleted as retired", async () => {
			flume.topic("orders");
			const charge = flume.on("orders", "charge", new RecordingHandler());
			await flume.start();

			retireSubscription(server, "charge");
			server.deletePosition(
				billingSubscription({
					topic: "orders",
					name: "charge",
					handler: new RecordingHandler(),
				}),
			);

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		describe("when the first re-read after a broadcast position's deletion fails", () => {
			it("re-reads again and ends the retired subscription without creating its position", async () => {
				flume.topic("orders");
				const notify = flume.on("orders", "notify", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});
				await flume.start();
				retireSubscription(server, "notify");
				broker.failEntryReadsWith(new Error("connection reset"), {
					topic: "orders",
					subscription: "notify",
				});

				server.deletePosition(
					billingSubscription({
						topic: "orders",
						name: "notify",
						handler: new RecordingHandler(),
					}),
				);
				await nextTurn();
				broker.restoreEntryReads();
				clock.advance(MAX_RECONNECT_DELAY_MS);
				await nextTurn();

				expect({
					state: notify.state,
					positions: server.instancePositions(new Topic("orders"), 0),
				}).toEqual({
					state: expect.objectContaining({
						status: "terminal",
						reason: "retired",
					}),
					positions: [],
				});
			});
		});

		it("ends the subscriptions of a topic whose stream a retire deleted as retired", async () => {
			flume.topic("orders");
			const charge = flume.on("orders", "charge", new RecordingHandler());
			await flume.start();

			retireTopic(server, "orders");
			server.deleteTopic(new Topic("orders"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});
	});

	describe("retire", () => {
		const charge = { topic: "orders", subscription: "charge" };

		async function declaredEarlier(): Promise<void> {
			const earlier = new Flume({
				namespace: "billing",
				broker: server.connect,
				clock,
				probe: new FakeProbe(),
			});
			earlier.topic("orders");
			earlier.on("orders", "charge", new RecordingHandler());
			await earlier.declare();
		}

		function chargeSubscription(): Subscription {
			return billingSubscription({
				topic: "orders",
				name: "charge",
				handler: new RecordingHandler(),
			});
		}

		function entryState(): unknown {
			const entry = server.subscriptionEntry({
				topic: "orders",
				namespace: "billing",
				name: "charge",
			});
			return entry === undefined ? entry : Object(entry).state;
		}

		it("writes the subscription's entry as retired and deletes its position", async () => {
			await declaredEarlier();

			await flume.retire([charge]);

			expect({
				state: entryState(),
				position: server.inspectPosition(chargeSubscription()).kind,
			}).toEqual({ state: "retired", position: "absent" });
		});

		it("keeps the entry's settings, owner and first declaration time", async () => {
			await declaredEarlier();
			const first = server.subscriptionEntry({
				topic: "orders",
				namespace: "billing",
				name: "charge",
			});

			await flume.retire([charge]);

			expect(
				server.subscriptionEntry({
					topic: "orders",
					namespace: "billing",
					name: "charge",
				}),
			).toEqual({
				...Object(first),
				state: "retired",
			});
		});

		it("ends a later start of the subscription as retired", async () => {
			await declaredEarlier();
			await flume.retire([charge]);
			const later = new Flume({
				namespace: "billing",
				broker: server.connect,
				probe: new FakeProbe(),
			});
			owners.push(later);
			later.topic("orders");
			const running = later.on("orders", "charge", new RecordingHandler());

			await later.start();

			expect(await running.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("ends the subscription where it runs as retired", async () => {
			flume.topic("orders");
			const running = flume.on("orders", "charge", new RecordingHandler());
			await flume.start();
			const retiring = new Flume({
				namespace: "billing",
				broker: server.connect,
				probe: new FakeProbe(),
			});

			await retiring.retire([charge]);

			expect(await running.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("closes the broker once retired", async () => {
			await declaredEarlier();

			await flume.retire([charge]);

			expect(flume.status().connected).toBe(false);
		});

		it("lets a later start run", async () => {
			await declaredEarlier();
			await flume.retire([charge]);

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("refuses a declare as busy while it runs", async () => {
			broker.holdConnects();
			const retiring = rejectionOf(flume.retire([charge]));

			const refusal = await rejectionOf(flume.declare());

			expect(refusal).toEqual(anError(FlumeBusyError));
			await flume.stop();
			await retiring;
		});

		it("is refused once started", async () => {
			await flume.start();

			expect(await rejectionOf(flume.retire([charge]))).toBeInstanceOf(
				FlumeAlreadyStartedError,
			);
		});

		describe("a topic", () => {
			const orders = { topic: "orders" };

			function topicState(): unknown {
				return Object(server.topicEntry("orders")).state;
			}

			function stream(): string {
				return server.inspectTopic(new Topic("orders")).kind;
			}

			it("writes the topic's entry as retired and deletes its stream once its subscriptions are retired", async () => {
				await declaredEarlier();

				await flume.retire([charge, orders]);

				expect({ state: topicState(), stream: stream() }).toEqual({
					state: "retired",
					stream: "absent",
				});
			});

			it("rejects an emit to it with reason retired", async () => {
				await declaredEarlier();
				await flume.retire([charge, orders]);
				const emitter = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				owners.push(emitter);
				await emitter.start();

				const rejection = await rejectionOf(
					emitter.emit("orders", "late", { id: "late-1" }),
				);

				expect(rejection).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
			});

			it("skips a subscription the index lists with no entry", async () => {
				await declaredEarlier();
				server.seedIndexMember(
					billingSubscription({
						topic: "orders",
						name: "refund",
						handler: new RecordingHandler(),
					}),
				);

				await flume.retire([charge, orders]);

				expect(topicState()).toBe("retired");
			});

			describe("while a subscription of the topic is active", () => {
				it("rejects with reason active-subscriptions and changes nothing", async () => {
					await declaredEarlier();

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({ rejection, state: topicState(), stream: stream() }).toEqual({
						rejection: anError(RetireRejectedError, {
							reason: "active-subscriptions",
						}),
						state: "active",
						stream: "present",
					});
				});
			});

			describe("from a namespace that does not own it", () => {
				it("rejects with reason not-owner and changes nothing", async () => {
					await declaredByAnotherNamespace("orders");

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({ rejection, state: topicState(), stream: stream() }).toEqual({
						rejection: anError(RetireRejectedError, { reason: "not-owner" }),
						state: "active",
						stream: "present",
					});
				});
			});

			describe("with no entry", () => {
				it("rejects with reason not-declared", async () => {
					const rejection = await rejectionOf(flume.retire([orders]));

					expect(rejection).toEqual(
						anError(RetireRejectedError, { reason: "not-declared" }),
					);
				});
			});

			describe("when the stream delete fails after the tombstone", () => {
				it("leaves the entry retired", async () => {
					await declaredEarlier();
					server.failTopicDeletesWith(new Error("connection reset"));

					await rejectionOf(flume.retire([charge, orders]));

					expect(topicState()).toBe("retired");
				});

				it("deletes the stream on a rerun", async () => {
					await declaredEarlier();
					server.failTopicDeletesWith(new Error("connection reset"));
					await rejectionOf(flume.retire([charge, orders]));
					server.failTopicDeletesWith(undefined);
					const rerun = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});

					await rerun.retire([orders]);

					expect({ state: topicState(), stream: stream() }).toEqual({
						state: "retired",
						stream: "absent",
					});
				});
			});
		});

		describe("when another writer replaces the entry first", () => {
			it("reads it again and writes it as retired", async () => {
				await declaredEarlier();
				server.loseNextEntryReplacement();

				await flume.retire([charge]);

				expect(entryState()).toBe("retired");
			});
		});

		describe("when the position delete fails after the tombstone", () => {
			it("leaves the entry retired", async () => {
				await declaredEarlier();
				server.failPositionDeletesWith(new Error("connection reset"));

				await rejectionOf(flume.retire([charge]));

				expect(entryState()).toBe("retired");
			});

			it("deletes the position on a rerun", async () => {
				await declaredEarlier();
				server.failPositionDeletesWith(new Error("connection reset"));
				await rejectionOf(flume.retire([charge]));
				server.failPositionDeletesWith(undefined);
				const rerun = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});

				await rerun.retire([charge]);

				expect(server.inspectPosition(chargeSubscription()).kind).toBe(
					"absent",
				);
			});
		});

		describe("when the subscription has no entry", () => {
			it("rejects as not declared and deletes nothing", async () => {
				server.seedPosition(
					billingSubscription({
						topic: "orders",
						name: "charge",
						handler: new RecordingHandler(),
					}),
					[],
				);

				const rejection = await rejectionOf(flume.retire([charge]));

				expect({
					rejection,
					position: server.inspectPosition(chargeSubscription()).kind,
				}).toEqual({
					rejection: anError(RetireRejectedError, { reason: "not-declared" }),
					position: "present",
				});
			});
		});

		describe("when the broker holds its replies", () => {
			beforeEach(async () => {
				await declaredEarlier();
				broker.holdTopology();
			});

			it("rejects at its default deadline of 30 s", async () => {
				const retiring = rejectionOf(flume.retire([charge]));
				await nextTurn();

				clock.advance(30_000);

				expect(await retiring).toEqual(
					anError(DeadlineExceededError, {
						operation: "retire",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its default deadline", async () => {
				const retiring = rejectionOf(flume.retire([charge]));
				await nextTurn();

				clock.advance(30_000);

				await retiring;

				expect(broker.connected).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const retiring = rejectionOf(
					flume.retire([charge], { deadlineMs: 1_000 }),
				);
				await nextTurn();

				clock.advance(1_000);

				expect(await retiring).toEqual(
					anError(DeadlineExceededError, {
						operation: "retire",
						deadlineMs: 1_000,
					}),
				);
			});

			it("rejects with the caller's reason when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const retiring = rejectionOf(
					flume.retire([charge], { signal: caller.signal }),
				);
				await nextTurn();

				caller.abort(reason);

				expect(await retiring).toEqual(reason);
			});

			it("closes the broker when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const retiring = rejectionOf(
					flume.retire([charge], { signal: caller.signal }),
				);
				await nextTurn();

				caller.abort(reason);

				await retiring;

				expect(broker.connected).toBe(false);
			});
		});

		describe("when the retire fails and closing the broker fails too", () => {
			const refused = new Error("retire refused");
			const closing = new Error("close failed");

			afterEach(() => broker.failClosesWith(undefined));

			it("rejects naming both errors", async () => {
				await declaredEarlier();
				broker.failDeclaresWith(refused);
				broker.failClosesWith(closing);

				expect(await rejectionOf(flume.retire([charge]))).toEqual(
					anError(RollbackFailedError, { failure: refused, rollback: closing }),
				);
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(
						await rejectionOf(flume.retire([charge], { deadlineMs })),
					).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "retire.deadlineMs",
						}),
					);
				},
			);
		});
	});

	describe("status", () => {
		it("reports the broker disconnected before start", () => {
			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected once started", async () => {
			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("reports the broker disconnected while its connection is down", async () => {
			await flume.start();

			broker.dropConnection();

			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected again once its connection returns", async () => {
			await flume.start();
			broker.dropConnection();

			broker.restoreConnection();

			expect(flume.status().connected).toBe(true);
		});
	});

	describe("stop", () => {
		it("closes the broker", async () => {
			await flume.start();

			await flume.stop();

			expect(broker.connected).toBe(false);
		});

		it("stops its consumers before it closes the broker", async () => {
			flume.on("orders", "charge", new RecordingHandler());
			await flume.start();

			await flume.stop();

			expect(broker.connected).toBe(false);
		});

		it("leaves no timer behind once it stops", async () => {
			await flume.start();

			await flume.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer behind when its probe stops it as its start ends a subscription", async () => {
			const earlier = chargingAndRefunding().instance;
			await earlier.declare();
			retireSubscription(server, "charge");
			const stoppingProbe = new StoppingProbe();
			const stoppedByProbe = new Flume({
				namespace: "billing",
				broker: server.connect,
				clock,
				probe: stoppingProbe,
			});
			stoppedByProbe.topic("orders");
			stoppedByProbe.on("orders", "charge", new RecordingHandler());
			stoppingProbe.stopWhenEnded(stoppedByProbe);

			await stoppedByProbe.start();
			await stoppingProbe.stopped;

			expect(clock.pendingTimers).toBe(0);
		});

		describe("when a settle of a waiting subscription is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				flume.on("orders", "charge", new RecordingHandler());
				await flume.start();
				broker.holdTopology();
				clock.advance(DECLARATION_REREAD_PERIOD_MS);
				await nextTurn();
				stopping = rejectionOf(flume.stop());
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("waits for the settle", async () => {
				clock.advance(29_999);

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects at its deadline, leaving the settle", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		it("stops delivering to its running subscriptions at once while a settle is in flight", async () => {
			const notified = new RecordingHandler();
			flume.topic("payments");
			flume.on("payments", "notify", notified);
			flume.on("orders", "charge", new RecordingHandler());
			await flume.start();
			broker.holdTopology();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			await nextTurn();

			const stopping = rejectionOf(flume.stop());
			await nextTurn();
			await flume.emit("payments", "one");
			await broker.idle();
			clock.advance(30_000);
			await stopping;

			expect(notified.events).toEqual([]);
		});

		describe("when a settle of a subscription waiting for its position is in flight", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				server.failPositionCreatesWith(new TopologyWriteRefusedError("memory"));
				flume.topic("orders");
				flume.on("orders", "refresh-cache", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});
				await flume.start();
				broker.holdTopology();
				clock.advance(0);
				await nextTurn();
				stopping = rejectionOf(flume.stop());
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("waits for the settle", async () => {
				clock.advance(29_999);

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects at its deadline, leaving the settle", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		it("reports no failure of a topology re-read its close ended", async () => {
			flume.topic("orders");
			await flume.start();
			broker.holdTopology();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			await nextTurn();
			const stopping = rejectionOf(flume.stop());

			clock.advance(30_000);
			await stopping;
			await nextTurn();

			expect(probe.topologyRereadFailures).toEqual([]);
		});

		describe("while a handler runs", () => {
			async function stoppingWhileHandling(stopDeadlineMs: number) {
				const entered = Promise.withResolvers<AbortSignal>();
				const stopped = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
					stopDeadlineMs,
				});
				stopped.topic("orders");
				stopped.on("orders", "charge", {
					async handle(_event, context) {
						entered.resolve(context.signal);
						await new Promise((resolve) =>
							context.signal.addEventListener("abort", resolve),
						);
					},
				});
				await stopped.start();
				await stopped.emit("orders", "one");
				const signal = await entered.promise;

				return { signal, stopping: stopped.stop() };
			}

			it.each([
				{ stopDeadlineMs: 5_000, cutoffMs: 4_000 },
				{ stopDeadlineMs: 1_000, cutoffMs: 500 },
			])(
				"cuts the handler off at $cutoffMs ms of a $stopDeadlineMs ms stop deadline, keeping the rest to release its delivery",
				async ({ stopDeadlineMs, cutoffMs }) => {
					const { signal, stopping } =
						await stoppingWhileHandling(stopDeadlineMs);

					clock.advance(cutoffMs - 1);
					await nextTurn();
					const before = signal.aborted;
					clock.advance(1);
					await nextTurn();
					const at = signal.aborted;
					await stopping;

					expect({ before, at }).toEqual({ before: false, at: true });
				},
			);

			it("cuts the handler off with the stop deadline as its reason", async () => {
				const { signal, stopping } = await stoppingWhileHandling(5_000);

				clock.advance(4_000);
				await stopping;

				expect(signal.reason).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 5_000,
					}),
				);
			});
		});

		describe("when the broker's close outlasts the stop deadline", () => {
			beforeEach(() => broker.holdCloses());

			it("rejects at its default deadline of 30 s, naming what the close left", async () => {
				await flume.start();
				const stopping = rejectionOf(flume.stop());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, { outstanding: ["fake connection"] }),
				);
			});

			it("ends the close with the stop deadline as its cause", async () => {
				await flume.start();
				const stopping = rejectionOf(flume.stop());
				await broker.untilCloseHeld();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, {
						cause: anError(DeadlineExceededError, {
							operation: "stop",
							deadlineMs: 30_000,
						}),
					}),
				);
			});

			describe("before its deadline", () => {
				let stopping: Promise<unknown>;

				beforeEach(async () => {
					await flume.start();
					stopping = rejectionOf(flume.stop());
					await broker.untilCloseHeld();
				});

				afterEach(async () => {
					clock.advance(30_000);
					await stopping;
				});

				it("keeps its deadline pending until 30 s have passed", async () => {
					clock.advance(29_999);

					expect(await settlesWithinATurn(stopping)).toBe(false);
				});
			});

			it("rejects at the stop deadline it was built with", async () => {
				const bounded = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
					stopDeadlineMs: 5_000,
				});
				server.broker(bounded.instanceId).holdCloses();
				await bounded.start();
				const stopping = rejectionOf(bounded.stop());
				await server.broker(bounded.instanceId).untilCloseHeld();

				clock.advance(5_000);

				expect(await stopping).toEqual(
					anError(CloseIncompleteError, {
						cause: anError(DeadlineExceededError, { deadlineMs: 5_000 }),
					}),
				);
			});
		});

		describe("when a consumer's stop outlasts the stop deadline", () => {
			let heldBroker: FakeBroker;
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const held = new Flume({
					namespace: "billing",
					broker: server.connect,
					clock,
					probe: new FakeProbe(),
				});
				heldBroker = server.broker(held.instanceId);
				held.topic("orders");
				held.on("orders", "charge", new RecordingHandler());
				await held.start();
				heldBroker.holdConsumerStops();
				stopping = rejectionOf(held.stop());
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("rejects at the stop deadline", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker", async () => {
				clock.advance(30_000);

				await stopping;

				expect(heldBroker.connected).toBe(false);
			});
		});

		describe("when a failed start is still rolling back at the stop deadline", () => {
			let stopping: Promise<unknown>;

			beforeEach(async () => {
				const failed = chargingAndRefunding();
				failed.broker.failPrepares(
					(sub) => sub.name === "refund",
					permissionRefused,
				);
				failed.broker.holdConsumerStops();
				void rejectionOf(failed.instance.start());
				await nextTurn();
				stopping = rejectionOf(failed.instance.stop());
				await nextTurn();
			});

			afterEach(async () => {
				clock.advance(30_000);
				await stopping;
			});

			it("rejects at the stop deadline", async () => {
				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(DeadlineExceededError, {
						operation: "stop",
						deadlineMs: 30_000,
					}),
				);
			});
		});

		describe("when a consumer fails to stop", () => {
			it("rejects naming the stop failure", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on("orders", "charge", new RecordingHandler());
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				const rejection = await rejectionOf(failing.stop());

				expect(rejection).toEqual(anError(WorkerStopFailedError));
			});

			it("still closes the broker", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on("orders", "charge", new RecordingHandler());
				await failing.start();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));

				await rejectionOf(failing.stop());

				expect(failingBroker.connected).toBe(false);
			});

			it("rejects with both failures when the broker's close fails too", async () => {
				const failing = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});
				const failingBroker = server.broker(failing.instanceId);
				failing.topic("orders");
				failing.on("orders", "charge", new RecordingHandler());
				await failing.start();
				const closing = new Error("close failed");
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));
				failingBroker.failClosesWith(closing);

				const rejection = await rejectionOf(failing.stop());

				expect(rejection).toEqual(
					anError(StopFailedError, {
						errors: [anError(WorkerStopFailedError), closing],
					}),
				);
			});

			it("rejects with both failures when a sweep is still in progress at its deadline", async () => {
				const failingServer = new FakeServer();
				const failing = new Flume({
					namespace: "billing",
					broker: failingServer.connect,
					clock,
					random: new FakeRandom(lowestJitter),
					probe: new FakeProbe(),
				});
				const failingBroker = failingServer.broker(failing.instanceId);
				failing.topic("orders", {
					retention: Retention.window({ maxAgeMs: 60_000 }),
				});
				failing.on("orders", "charge", new RecordingHandler());
				await failing.start();
				failingBroker.holdSweeps();
				clock.advance(4_800);
				await nextTurn();
				failingBroker.failConsumerStopsWith(new Error("consumer stop failed"));
				const stopping = rejectionOf(failing.stop());
				await nextTurn();

				clock.advance(30_000);

				expect(await stopping).toEqual(
					anError(StopFailedError, {
						errors: [
							anError(WorkerStopFailedError),
							anError(DeadlineExceededError, {
								operation: "stop",
								deadlineMs: 30_000,
							}),
						],
					}),
				);
			});
		});
	});

	describe("topic", () => {
		it("refuses a second declaration of the same topic", () => {
			flume.topic("orders");

			expect(() => flume.topic("orders")).toThrow(
				anError(InvalidDeclarationError, { field: "topic" }),
			);
		});

		it("refuses an ill-formed topic name", () => {
			expect(() => flume.topic("Orders")).toThrow(
				anError(InvalidNameError, { kind: "topic", value: "Orders" }),
			);
		});

		it("records the deduplication window it declares in the topic's entry", async () => {
			flume.topic("orders", { deduplicationWindowMs: 300_000 });

			await flume.declare();

			expect(server.topicEntry("orders")).toMatchObject({
				settings: { deduplicationWindowMs: 300_000 },
			});
		});

		it("refuses a deduplication window longer than the topic's age", () => {
			const declare = () =>
				flume.topic("orders", {
					retention: Retention.window({ maxAgeMs: 60_000 }),
					deduplicationWindowMs: 60_001,
				});

			expect(declare).toThrow(
				anError(InvalidDeclarationError, { field: "deduplicationWindowMs" }),
			);
		});

		describe("when the broker cannot cap a topic's bytes", () => {
			const retention = Retention.window({ maxAgeMs: 3_600_000, maxBytes: 1 });

			it("refuses a topic declared with maxBytes", () => {
				const uncapped = new Flume({
					namespace: "billing",
					broker: new FakeServer({ capsTopicBytes: false }).connect,
					probe: new FakeProbe(),
				});

				expect(() => uncapped.topic("orders", { retention })).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxBytes" }),
				);
			});
		});
	});

	describe("when registering", () => {
		it("takes its delivery mode and its attempts as plain values", async () => {
			const handler = new RecordingHandler();
			handler.shouldFail = true;
			flume.topic("orders");
			flume.on("orders", "charge", handler, {
				delivery: "competing",
				retry: { maxAttempts: 1 },
			});
			await flume.start();

			await flume.emit("orders", { orderId: "o-1" });
			await broker.idle();

			expect(probe.parkedCalls.map((call) => call.cause)).toEqual([
				"exhausted",
			]);
		});

		it("refuses a retry option it does not know", () => {
			const retry = { maxAttempts: 5, delayMs: 100 };

			expect(() =>
				flume.on("orders", "charge", new RecordingHandler(), { retry }),
			).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "subscription.retry.delayMs",
				}),
			);
		});

		it("rejects a second subscription with the same identity, naming it", () => {
			flume.on("user.created", "send-welcome", new RecordingHandler());

			const again = () =>
				flume.on("user.created", "send-welcome", new RecordingHandler());

			expect(again).toThrow(
				anError(DuplicateSubscriptionError, {
					topic: "user.created",
					namespace: "billing",
					subscription: "send-welcome",
				}),
			);
		});

		it("rejects a second subscription with the same identity and another delivery mode", () => {
			flume.on("user.created", "send-welcome", new RecordingHandler());

			const again = () =>
				flume.on("user.created", "send-welcome", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				});

			expect(again).toThrow(
				anError(DuplicateSubscriptionError, {
					topic: "user.created",
					namespace: "billing",
					subscription: "send-welcome",
				}),
			);
		});

		it("refuses a slot count below 1", () => {
			const register = () =>
				flume.on("user.created", "send-welcome", new RecordingHandler(), {
					slots: 0,
				});

			expect(register).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "subscription.slots",
					requirement: "an integer of at least 1",
				}),
			);
		});

		it("runs each instance in one process up to its own slots of one subscription", async () => {
			const released = Promise.withResolvers<void>();
			const runs: string[] = [];
			const holding = (instance: string) => ({
				async handle() {
					runs.push(instance);
					await released.promise;
				},
			});
			flume.topic("orders");
			flume.on("orders", "charge", holding("one slot"), { slots: 1 });
			await flume.start();
			const other = new Flume({
				namespace: "billing",
				broker: server.connect,
				probe: new FakeProbe(),
			});
			owners.push(other);
			other.on("orders", "charge", holding("three slots"), { slots: 3 });
			await other.start();

			for (const order of [1, 2, 3, 4, 5]) await flume.emit("orders", order);
			await nextTurn();
			const running = [...runs].sort();
			released.resolve();

			expect(running).toEqual([
				"one slot",
				"three slots",
				"three slots",
				"three slots",
			]);
		});

		it("refuses a function where a handler object is required", () => {
			const handle = async () => {};
			const callable = Object.assign(handle, { handle });

			const register = () => flume.on("user.created", "send-welcome", callable);

			expect(register).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "subscription.handler",
				}),
			);
		});
	});

	describe("when emitting", () => {
		it.each(["*", ">", "orders:dead:billing", "Orders"])(
			"refuses the ill-formed topic name %s",
			async (topic) => {
				const emitted = flume.emit(topic, "payload");

				expect(await rejectionOf(emitted)).toEqual(
					anError(InvalidNameError, { kind: "topic", value: topic }),
				);
				expect(broker.published).toHaveLength(0);
			},
		);

		it("publishes to a topic it declared without reading the topic's entry", async () => {
			flume.topic("orders");
			await flume.start();
			broker.failDeclaresWith(new Error("control connection reset"));

			await flume.emit("orders", "one");

			expect(broker.publishedTo("orders")).toHaveLength(1);
		});

		describe("to a topic another namespace has declared", () => {
			beforeEach(() => declaredByAnotherNamespace("orders"));

			it("publishes the event", async () => {
				await flume.start();

				await flume.emit("orders", "one");

				expect(broker.publishedTo("orders")).toHaveLength(1);
			});

			it("keeps publishing without reading the topic's entry again", async () => {
				await flume.start();
				await flume.emit("orders", "one");
				broker.failDeclaresWith(new Error("control connection reset"));

				await flume.emit("orders", "two");

				expect(broker.publishedTo("orders")).toHaveLength(2);
			});
		});

		describe("to a topic no namespace has declared", () => {
			it("rejects the event as not declared without publishing it", async () => {
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "not-declared" }),
				);
				expect(broker.published).toHaveLength(0);
			});

			it("rejects the next emit while the topic stays undeclared", async () => {
				await flume.start();
				await rejectionOf(flume.emit("orders", "one"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "not-declared" }),
				);
			});

			it("reads the topic's entry again on the next emit", async () => {
				await flume.start();
				await rejectionOf(flume.emit("orders", "one"));
				await declaredByAnotherNamespace("orders");

				await flume.emit("orders", "two");

				expect(broker.publishedTo("orders")).toHaveLength(1);
			});
		});

		describe("to a topic whose entry is retired", () => {
			beforeEach(() => declaredByAnotherNamespace("orders"));

			it("rejects the event as retired without publishing it", async () => {
				retireTopic(server, "orders");
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
				expect(broker.published).toHaveLength(0);
			});

			it("rejects the event as retired when it declared the topic too", async () => {
				retireTopic(server, "orders");
				flume.topic("orders");
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
				expect(broker.published).toHaveLength(0);
			});

			it("rejects the event as retired once the retire deletes a stream it published to", async () => {
				await flume.start();
				await flume.emit("orders", "one");
				retireTopic(server, "orders");
				server.deleteTopic(new Topic("orders"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
			});
		});

		describe("to a topic whose stream is gone and whose entry cannot be read", () => {
			it("rejects the event as lost", async () => {
				await declaredByAnotherNamespace("orders");
				await flume.start();
				await flume.emit("orders", "one");
				server.deleteTopic(new Topic("orders"));
				broker.failDeclaresWith(new Error("control connection reset"));

				const emitted = flume.emit("orders", "two");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "lost" }),
				);
			});
		});

		describe("to a topic whose entry is not a record entry", () => {
			it("rejects the event as an invalid record without publishing it", async () => {
				await declaredByAnotherNamespace("orders");
				const address = { kind: "topic", topic: new Topic("orders") } as const;
				const stored = server.readEntry(address);
				if (stored.kind === "absent") throw new Error("no entry to corrupt");
				server.replaceEntry(address, {
					current: stored.bytes,
					next: new TextEncoder().encode("{"),
				});
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, { reason: "invalid-record" }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("to a topic whose entry it cannot act on", () => {
			it.each([
				[
					"holds a value outside its bounds",
					{ settings: { maxAgeMs: 1 } },
					"invalid-record",
				],
				[
					"is of a version it does not support",
					{ version: 2 },
					"unsupported-record-version",
				],
			] as const)(
				"rejects the event when the entry %s without publishing it",
				async (_, change, reason) => {
					await declaredByAnotherNamespace("orders");
					rewritten(server, topicAddress("orders"), change);
					await flume.start();

					const emitted = flume.emit("orders", "one");

					expect(await rejectionOf(emitted)).toEqual(
						anError(PublishRejectedError, { reason }),
					);
					expect(broker.published).toHaveLength(0);
				},
			);

			it("rejects an emit to a topic it declared whose entry it cannot act on", async () => {
				await declaredByAnotherNamespace("orders");
				rewritten(server, topicAddress("orders"), { version: 2 });
				flume.topic("orders");
				await flume.start();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, {
						reason: "unsupported-record-version",
					}),
				);
			});
		});

		describe("when the topic's entry cannot be read", () => {
			it("refuses the event as record-unavailable, keeping the read's error, without publishing it", async () => {
				const reset = new Error("control connection reset");
				await flume.start();
				broker.failDeclaresWith(reset);

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRefusedError, {
						reason: "record-unavailable",
						cause: reset,
					}),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker refuses this instance permission to read the topic's entry", () => {
			it("rejects the event as permission, keeping the broker's error, without publishing it", async () => {
				const denial = new Error(
					"NOPERM no permissions to run the 'get' command",
				);
				await flume.start();
				broker.failDeclaresWith(
					new TopologyReadRefusedError("permission", denial),
				);

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRejectedError, {
						reason: "permission",
						cause: denial,
					}),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker's connection is down", () => {
			it("refuses an event to a topic it has not declared as disconnected without publishing it", async () => {
				await flume.start();
				broker.dropConnection();

				const emitted = flume.emit("orders", "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishRefusedError, { reason: "disconnected" }),
				);
				expect(broker.published).toHaveLength(0);
			});
		});

		describe("when the broker cannot cap a topic's entries", () => {
			const limited = Retention.window({ maxAgeMs: 3_600_000, maxEntries: 1 });
			let uncapped: FakeServer;

			beforeEach(() => {
				uncapped = new FakeServer({ capsTopicEntries: false });
			});

			function onUncapped(namespace: string): Flume {
				const instance = new Flume({
					namespace,
					broker: uncapped.connect,
					clock,
					probe: new FakeProbe(),
				});
				owners.push(instance);
				return instance;
			}

			it("refuses an emit as full to its topic holding maxEntries messages", async () => {
				const owner = onUncapped("billing");
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				clock.advance(LENGTH_READ_PERIOD_MS);

				const refusal = await rejectionOf(owner.emit("orders", "two"));

				expect(refusal).toEqual(
					anError(PublishRefusedError, { reason: "full" }),
				);
			});

			it("refuses an emit as full to another namespace's topic holding maxEntries messages", async () => {
				const owner = onUncapped("orders");
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const producer = onUncapped("billing");
				await producer.start();

				const refusal = await rejectionOf(producer.emit("orders", "two"));

				expect(refusal).toEqual(
					anError(PublishRefusedError, { reason: "full" }),
				);
			});

			it("takes the maxEntries a reconcile records from the next re-read", async () => {
				const owner = onUncapped("billing");
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const reconciler = onUncapped("billing");
				reconciler.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000 }),
				});
				await reconciler.declare({ reconcile: true });
				await advanceInSteps(clock, {
					steps: 1,
					stepMs: DECLARATION_REREAD_PERIOD_MS,
				});

				const emitted = owner.emit("orders", "two");

				expect(await emitted).toBeUndefined();
			});

			it("takes the maxEntries a reconcile records from the next re-read on an instance that only emits to the topic", async () => {
				const owner = onUncapped("orders");
				owner.topic("orders", { retention: limited });
				await owner.start();
				await owner.emit("orders", "one");
				const producer = onUncapped("billing");
				await producer.start();
				await producer.emit("orders", "two").catch(() => {});
				const reconciler = onUncapped("orders");
				reconciler.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000 }),
				});
				await reconciler.declare({ reconcile: true });
				await advanceInSteps(clock, {
					steps: 1,
					stepMs: DECLARATION_REREAD_PERIOD_MS,
				});

				const emitted = producer.emit("orders", "three");

				expect(await emitted).toBeUndefined();
			});
		});
	});

	describe("when the namespace is ill-formed", () => {
		it("refuses construction naming the namespace", () => {
			const construct = () =>
				new Flume({ namespace: "Billing", broker: server.connect });

			expect(construct).toThrow(
				anError(InvalidNameError, { kind: "namespace", value: "Billing" }),
			);
		});
	});

	describe("when the stop deadline is out of range", () => {
		it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
			"refuses a deadline of %p naming the stop deadline",
			(stopDeadlineMs) => {
				const construct = () =>
					new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
						stopDeadlineMs,
					});

				expect(construct).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "stopDeadlineMs",
					}),
				);
			},
		);
	});

	describe("when the publish deadline is out of range", () => {
		it("refuses construction naming the publish deadline", () => {
			const construct = () =>
				new Flume({
					namespace: "billing",
					broker: server.connect,
					codec: new JsonCodec(),
					probe: new FakeProbe(),
					publishDeadlineMs: 99,
				});

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "publishDeadlineMs",
				}),
			);
		});
	});

	describe("when built", () => {
		let built: FlumeInstance[];
		const recordingFactory = (instance: FlumeInstance) => {
			built.push(instance);
			return new FakeServer().connect(instance);
		};

		beforeEach(() => {
			built = [];
		});

		it("builds one broker for its own clock, random source and instance id", () => {
			const clock = new FakeClock(startedAt);
			const random = new FakeRandom(lowestJitter);

			const app = new Flume({
				namespace: "billing",
				broker: recordingFactory,
				clock,
				random,
				probe: new FakeProbe(),
			});

			expect(built).toHaveLength(1);
			expect(built[0].id).toBe(app.instanceId);
			expect(built[0].clock).toBe(clock);
			expect(built[0].random).toBe(random);
		});

		it("builds its broker for the system clock and random source when the host passes none", () => {
			new Flume({ namespace: "billing", broker: recordingFactory });

			expect(built[0].clock).toBeInstanceOf(SystemClock);
			expect(built[0].random).toBeInstanceOf(SystemRandom);
		});

		it("builds no broker when its configuration is invalid", () => {
			const invalid = () =>
				new Flume({
					namespace: "billing",
					broker: recordingFactory,
					publishDeadlineMs: 99,
				});

			expect(invalid).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "publishDeadlineMs" }),
			);
			expect(built).toHaveLength(0);
		});

		it("refuses a random source that returns the wrong number of bytes", () => {
			const short = new (class extends FakeRandom {
				override bytes(): Uint8Array {
					return Uint8Array.of(1);
				}
			})();

			const construct = () =>
				new Flume({
					namespace: "billing",
					broker: recordingFactory,
					random: short,
				});

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "random.bytes" }),
			);
		});

		it("builds no broker for a random source that returns the wrong number of bytes", () => {
			const short = new (class extends FakeRandom {
				override bytes(): Uint8Array {
					return Uint8Array.of(1);
				}
			})();

			const construct = () =>
				new Flume({
					namespace: "billing",
					broker: recordingFactory,
					random: short,
				});

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "random.bytes" }),
			);
			expect(built).toHaveLength(0);
		});
	});

	describe("without a clock or random source", () => {
		let own: FakeBroker;
		let defaulted: Flume;

		beforeEach(() => {
			const ownServer = new FakeServer();
			defaulted = new Flume({
				namespace: "billing",
				broker: ownServer.connect,
				codec: new JsonCodec(),
				probe: new FakeProbe(),
			});
			own = ownServer.broker(defaulted.instanceId);
		});

		afterEach(() => defaulted.stop());

		it("stamps an event from the system clock", async () => {
			defaulted.topic("user.created");
			await defaulted.start();
			const before = new SystemClock().now();

			await defaulted.emit("user.created", "payload");

			const { dispatchedAt } = Envelope.parse(own.published[0].body);
			expect(dispatchedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
			expect(dispatchedAt.getTime()).toBeLessThanOrEqual(
				new SystemClock().now().getTime(),
			);
		});

		it("names an event with a random UUID from the system random source", async () => {
			defaulted.topic("user.created");
			await defaulted.start();
			await defaulted.emit("user.created", "payload");

			expect(Envelope.parse(own.published[0].body).id.value).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});

		it("draws a 16-character hexadecimal instance id from system randomness", () => {
			const other = new Flume({
				namespace: "billing",
				broker: new FakeServer().connect,
			});

			expect(defaulted.instanceId).toMatch(/^[0-9a-f]{16}$/);
			expect(other.instanceId).toMatch(/^[0-9a-f]{16}$/);
		});

		it("draws a distinct instance id for each instance", () => {
			const other = new Flume({
				namespace: "billing",
				broker: new FakeServer().connect,
			});

			expect(other.instanceId).not.toBe(defaulted.instanceId);
		});
	});

	describe("without a codec", () => {
		const order = { orderId: "o-1", lines: [{ sku: "a", quantity: 2 }] };
		let own: FakeBroker;
		let minimal: Flume;

		beforeEach(() => {
			const ownServer = new FakeServer();
			minimal = new Flume({
				namespace: "billing",
				broker: ownServer.connect,
				probe: new FakeProbe(),
			});
			own = ownServer.broker(minimal.instanceId);
		});

		afterEach(() => minimal.stop());

		it("delivers an emitted plain object to its handler", async () => {
			const handler = new RecordingHandler();
			minimal.topic("orders");
			minimal.on("orders", "charge", handler);
			await minimal.start();

			await minimal.emit("orders", order);
			await own.idle();

			expect(handler.payloads()).toEqual([order]);
		});

		it("writes the payload exactly as JSON.stringify writes it", async () => {
			minimal.topic("orders");
			await minimal.start();
			await minimal.emit("orders", order);

			expect(Envelope.parse(own.published[0].body).payload).toEqual(
				new TextEncoder().encode(JSON.stringify(order)),
			);
		});
	});
});
