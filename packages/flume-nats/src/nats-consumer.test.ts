import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	extensionIntervalMs,
	FlumeInstance,
	MAX_LEASE_MS,
	ParkingLostError,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	FakeClock,
	FakeRandom,
	MIN_LEASE_MS,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	PermissionViolationError,
	RequestError,
	Status,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import {
	MAX_PULL_EXPIRY_MS,
	MIN_PULL_EXPIRY_MS,
	NatsConsumer,
	Pull,
	pullExpiryMs,
} from "./nats-consumer";
import { JetStreamDelivery } from "./nats-delivered-message";
import { parkMessageId } from "./nats-names";
import { PullStatusError } from "./pull-status-error";
import { ArrivingPull } from "./test-support/arriving-pull";
import { elapsed } from "./test-support/elapsed";
import { EndedPull } from "./test-support/ended-pull";
import { JoinedPull } from "./test-support/joined-pull";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ScriptedParkingPublisher } from "./test-support/scripted-parking-publisher";
import { ScriptedPulls } from "./test-support/scripted-pulls";
import { SpyJetStreamDelivery } from "./test-support/spy-jet-stream-delivery";
import { StatusFeed } from "./test-support/status-feed";
import { WaitingPull } from "./test-support/waiting-pull";

const systemClock = new SystemClock();
const DISCONNECT: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const RECONNECT: Status = { type: "reconnect", server: "127.0.0.1:4222" };
/** Half of the first reconnect delay's ceiling, as the fake random draws it. */
const FIRST_DELAY_MS = 125;
/** The longest pause after a failed pull. */
const MAX_RECONNECT_DELAY_MS = 10_000;

const consumerNotFound = new JetStreamApiError({
	err_code: JetStreamApiCodes.ConsumerNotFound,
	code: 404,
	description: "consumer not found",
});

function pulled(source: ScriptedPulls, times: number): Promise<void> {
	return pollUntil(
		`${times} pulls are sent`,
		() => source.sent === times,
		1_000,
		systemClock,
	);
}

function redriveOf(script: Pull[] = [], log: string[] = []): ScriptedPulls {
	return new ScriptedPulls(script, log, "redrive", () => new EndedPull());
}

const subscription = new Subscription({
	topic: new Topic("orders"),
	namespace: "shipping",
	name: "label.print",
	handler: new RecordingHandler(),
	retry: new RetryPolicy({ maxAttempts: 3 }),
	delivery: DeliveryMode.Competing,
});

describe(NatsConsumer, () => {
	let clock: FakeClock;
	let instance: FlumeInstance;
	let consumer: NatsConsumer;

	function consumerOf(
		pulls: Pull[] | ScriptedPulls,
		{
			statuses = new StatusFeed(),
			sub = subscription,
			terms = { leaseMs: sub.leaseMs, removesAcknowledged: false },
			deliver = async () => {},
			flush = async () => {},
			parking = new ScriptedParkingPublisher(),
			redrive = redriveOf(),
			deletePosition = async () => {},
		}: {
			statuses?: StatusFeed;
			sub?: Subscription;
			terms?: ConsumerTerms;
			deliver?: (msg: DeliveredMessage) => Promise<void>;
			flush?: () => Promise<void>;
			parking?: ScriptedParkingPublisher;
			redrive?: ScriptedPulls;
			deletePosition?: () => Promise<void>;
		} = {},
	): NatsConsumer {
		const topic = {
			source: pulls instanceof ScriptedPulls ? pulls : new ScriptedPulls(pulls),
			stream: "flume__orders",
		};
		consumer = new NatsConsumer({
			sub,
			terms,
			deliver,
			routes:
				sub.delivery === DeliveryMode.Broadcast
					? { topic }
					: {
							topic,
							redrive: {
								source: redrive,
								stream: "flume__orders__redrive",
							},
						},
			connection: new NatsConnectionState(
				statuses,
				new GuardedBrokerProbe(new RecordingBrokerProbe()),
			),
			instance,
			flush,
			parking,
			deletePosition,
		});
		return consumer;
	}

	function readFailuresOf(subject: NatsConsumer): unknown[] {
		const failures: unknown[] = [];
		subject.lifetime.observeReadFailures((cause) => failures.push(cause));
		return failures;
	}

	beforeEach(() => {
		clock = new FakeClock();
		instance = createFlumeInstance({ clock, random: new FakeRandom(0.5) });
	});

	afterEach(() => consumer.stop());

	it("reports a pull the server turned away as a failed read and keeps the subscription running", async () => {
		const turnedAway = new PullStatusError(409, "Exceeded MaxWaiting");
		const subject = consumerOf([new EndedPull(turnedAway), new EndedPull()]);
		const failures = readFailuresOf(subject);

		await subject.activate();

		await pollUntil(
			"the pull fails",
			() => failures.length === 1,
			1_000,
			systemClock,
		);
		expect([failures, subject.lifetime.state.status]).toEqual([
			[turnedAway],
			"running",
		]);
	});

	it("pulls again as soon as the connection is back instead of waiting out its pause", async () => {
		const statuses = new StatusFeed();
		const pulls = new ScriptedPulls([
			new EndedPull(new TimeoutError()),
			new EndedPull(),
		]);
		const subject = consumerOf(pulls, { statuses });
		const failures = readFailuresOf(subject);
		await subject.activate();
		await pollUntil(
			"the pull fails",
			() => failures.length === 1,
			1_000,
			systemClock,
		);
		await statuses.push(DISCONNECT);

		await statuses.push(RECONNECT);

		await pollUntil(
			"the second pull is fetched",
			() => pulls.sent >= 2,
			1_000,
			systemClock,
		);
	});

	it("stops while it pauses after a failed pull", async () => {
		const subject = consumerOf([
			new EndedPull(new PullStatusError(409, "Exceeded MaxWaiting")),
		]);
		const failures = readFailuresOf(subject);
		await subject.activate();
		await pollUntil(
			"the pull fails",
			() => failures.length === 1,
			1_000,
			systemClock,
		);

		await subject.stop();

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("reads on, and stops, while the server has yet to say whether its consumer is gone", async () => {
		const pulls = new ScriptedPulls([new EndedPull(new TimeoutError())]);
		pulls.beforeLookup = new Promise(() => {});
		const subject = consumerOf(pulls);
		await subject.activate();
		await pollUntil(
			"the lookup is sent",
			() => pulls.lookups === 1,
			1_000,
			systemClock,
		);

		clock.advance(FIRST_DELAY_MS);
		await pollUntil(
			"the second pull is sent",
			() => pulls.sent === 2,
			1_000,
			systemClock,
		);
		await subject.stop();

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("reports no failed read once it has stopped", async () => {
		const pulls = new ScriptedPulls([new EndedPull(new TimeoutError())]);
		const lookup = Promise.withResolvers<void>();
		pulls.beforeLookup = lookup.promise;
		const subject = consumerOf(pulls);
		const failures = readFailuresOf(subject);
		await subject.activate();
		await pollUntil(
			"the lookup is sent",
			() => pulls.lookups === 1,
			1_000,
			systemClock,
		);

		await subject.stop();
		lookup.resolve();
		await elapsed(0, systemClock);

		expect(failures).toEqual([]);
	});

	it("stops at once when its pull fails as it stops", async () => {
		const arrival = Promise.withResolvers<JetStreamDelivery>();
		const pulls = new ScriptedPulls([new ArrivingPull(arrival.promise)]);
		const subject = consumerOf(pulls);
		await subject.activate();
		await pollUntil(
			"the pull is sent",
			() => pulls.sent === 1,
			1_000,
			systemClock,
		);

		const stopping = subject.stop();
		arrival.reject(new TimeoutError());
		await stopping;

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("pauses for the first delay again after a completed pull ends a run of failures", async () => {
		const failed = () =>
			new EndedPull(new PullStatusError(409, "Exceeded MaxWaiting"));
		const pulls = new ScriptedPulls([
			failed(),
			failed(),
			new EndedPull(),
			failed(),
			new EndedPull(),
		]);
		const subject = consumerOf(pulls);
		const failures = readFailuresOf(subject);
		await subject.activate();
		await pollUntil(
			"the first pull fails",
			() => failures.length === 1,
			1_000,
			systemClock,
		);
		clock.advance(FIRST_DELAY_MS);
		await pollUntil(
			"the second pull is fetched",
			() => pulls.sent === 2,
			1_000,
			systemClock,
		);
		clock.advance(250);
		await pollUntil(
			"the fourth pull is fetched",
			() => pulls.sent === 4,
			1_000,
			systemClock,
		);

		clock.advance(FIRST_DELAY_MS);

		await pollUntil(
			"the fifth pull is fetched",
			() => pulls.sent >= 5,
			1_000,
			systemClock,
		);
	});

	it("ends the subscription as failed when the connection closed", async () => {
		const subject = consumerOf([new EndedPull(new ClosedConnectionError())]);

		await subject.activate();

		expect(await subject.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "failed",
			cause: expect.any(ClosedConnectionError),
		});
	});

	describe("when the connection drops while a pull waits", () => {
		it("ends the pull, and sends no other until the connection is back", async () => {
			const statuses = new StatusFeed();
			const log: string[] = [];
			const pulls = new ScriptedPulls(
				[new WaitingPull(() => log.push("stopped"))],
				log,
			);
			await consumerOf(pulls, { statuses }).activate();
			await pollUntil(
				"the pull is sent",
				() => pulls.sent === 1,
				1_000,
				systemClock,
			);

			await statuses.push(DISCONNECT);
			clock.advance(MAX_RECONNECT_DELAY_MS);
			log.push("back");
			await statuses.push(RECONNECT);
			await pollUntil(
				"the next pull is sent",
				() => pulls.sent === 2,
				1_000,
				systemClock,
			);

			expect(log).toEqual(["topic 4", "stopped", "back", "topic 4"]);
		});

		it("sends no topic pull after its redrive pull until the connection is back", async () => {
			const statuses = new StatusFeed();
			const log: string[] = [];
			const redrive = redriveOf([new WaitingPull()], log);
			const topic = new ScriptedPulls([], log);
			await consumerOf(topic, { statuses, redrive }).activate();
			await pollUntil(
				"the redrive pull is sent",
				() => redrive.sent === 1,
				1_000,
				systemClock,
			);

			await statuses.push(DISCONNECT);
			log.push("back");
			await statuses.push(RECONNECT);
			await pollUntil(
				"the topic is pulled",
				() => topic.sent === 1,
				1_000,
				systemClock,
			);

			expect(log).toEqual(["redrive 4", "back", "redrive 4", "topic 4"]);
		});

		it("reports no failed read for a pull that fails with it", async () => {
			const statuses = new StatusFeed();
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const pulls = new ScriptedPulls([new ArrivingPull(arrival.promise)]);
			const subject = consumerOf(pulls, { statuses });
			const failures = readFailuresOf(subject);
			await subject.activate();
			await pollUntil(
				"the pull is sent",
				() => pulls.sent === 1,
				1_000,
				systemClock,
			);
			await statuses.push(DISCONNECT);

			arrival.reject(new TimeoutError());
			await statuses.push(RECONNECT);
			await pollUntil(
				"the next pull is sent",
				() => pulls.sent === 2,
				1_000,
				systemClock,
			);

			expect(failures).toEqual([]);
		});
	});

	it.each([
		"$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print",
		"$JS.API.CONSUMER.MSG.NEXT.flume__orders__redrive.shipping__label_print",
		"$JS.ACK.flume__orders.shipping__label_print.1.7.1.1700000000000000000.0",
		"$JS.ACK.flume__orders__redrive.shipping__label_print.1.7.1.1700000000000000000.0",
	])(
		"ends the subscription as failed once the server denies a publish to %s",
		async (denied) => {
			const statuses = new StatusFeed();
			const subject = consumerOf([], { statuses });
			await subject.activate();
			const denial = new PermissionViolationError("denied", "publish", denied);

			await statuses.push({ type: "error", error: denial });

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "failed",
				cause: denial,
			});
		},
	);

	it("keeps the subscription running when the server denies another subscription's publish", async () => {
		const statuses = new StatusFeed();
		const subject = consumerOf([], { statuses });
		await subject.activate();

		await statuses.push({
			type: "error",
			error: new PermissionViolationError(
				"denied",
				"publish",
				"$JS.ACK.flume__orders.billing__charge.1.7.1.1700000000000000000.0",
			),
		});

		expect(subject.lifetime.state.status).toBe("running");
	});

	describe("when stopped", () => {
		it("resolves once the server has dropped its pull", async () => {
			const events: string[] = [];
			const confirmed = Promise.withResolvers<void>();
			const pulls = new ScriptedPulls([
				new WaitingPull(() => events.push("pull stopped")),
			]);
			const subject = consumerOf(pulls, {
				flush: async () => {
					events.push("flush sent");
					await confirmed.promise;
					events.push("server confirmed");
				},
			});
			await subject.activate();
			await pollUntil(
				"the pull is sent",
				() => pulls.sent === 1,
				1_000,
				systemClock,
			);

			const stopping = subject.stop().then(() => events.push("stopped"));
			await pollUntil(
				"the flush is sent",
				() => events.includes("flush sent"),
				1_000,
				systemClock,
			);
			confirmed.resolve();
			await stopping;

			expect(events).toEqual([
				"pull stopped",
				"flush sent",
				"server confirmed",
				"stopped",
			]);
		});

		it("resolves without a flush while disconnected, since the server dropped the pull with the connection", async () => {
			const statuses = new StatusFeed();
			let flushes = 0;
			const subject = consumerOf([new WaitingPull()], {
				statuses,
				flush: () => {
					flushes++;
					return new Promise<void>(() => {});
				},
			});
			await subject.activate();
			await statuses.push(DISCONNECT);

			await subject.stop();

			expect(flushes).toBe(0);
		});

		it("stops when the connection drops before the server confirms", async () => {
			const subject = consumerOf([new WaitingPull()], {
				flush: async () => {
					throw new RequestError("connection disconnected");
				},
			});
			await subject.activate();

			await subject.stop();

			expect(subject.lifetime.state.status).toBe("stopped");
		});
	});

	describe("when a park of a delivery fails", () => {
		async function failedPark(refusal: unknown): Promise<NatsConsumer> {
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const parkStarted = Promise.withResolvers<void>();
			const parked = Promise.withResolvers<void>();
			const parking = new ScriptedParkingPublisher();
			const subject = consumerOf(
				new ScriptedPulls([new ArrivingPull(arrival.promise)]),
				{
					parking,
					deliver: async (msg) => {
						const park = msg.park(
							subscription.parkingAddress(),
							new Uint8Array([7]),
							new AbortController().signal,
						);
						parkStarted.resolve();
						await park.catch(() => {});
						parked.resolve();
					},
				},
			);
			await subject.activate();
			arrival.resolve(new SpyJetStreamDelivery());
			await parkStarted.promise;

			parking.refuse(refusal);
			await parked.promise;
			return subject;
		}

		it("ends the subscription as lost when its parking stream is gone", async () => {
			const lost = new ParkingLostError();

			const subject = await failedPark(lost);

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: lost,
			});
		});

		it("keeps the subscription running when the server refused it for another cause", async () => {
			const subject = await failedPark(new Error("parking refused"));

			expect(subject.lifetime.state.status).toBe("running");
		});
	});

	describe("when its redrive route holds messages", () => {
		it("pulls from it first, for every free slot, then pulls the topic for the slots left", async () => {
			const log: string[] = [];
			const redrive = redriveOf(
				[new ArrivingPull(Promise.resolve(new SpyJetStreamDelivery()))],
				log,
			);
			const handling = Promise.withResolvers<void>();
			const subject = consumerOf(new ScriptedPulls([], log), {
				redrive,
				deliver: () => handling.promise,
			});

			await subject.activate();

			await pollUntil(
				"the topic is pulled",
				() => log.length === 2,
				1_000,
				systemClock,
			);
			handling.resolve();
			expect(log).toEqual(["redrive 4", "topic 3"]);
		});

		it("pulls no topic while they fill every slot", async () => {
			const log: string[] = [];
			const redriven = Array.from(
				{ length: subscription.slots },
				() => new ArrivingPull(Promise.resolve(new SpyJetStreamDelivery())),
			);
			const handling = Promise.withResolvers<void>();
			let handled = 0;
			const subject = consumerOf(new ScriptedPulls([], log), {
				redrive: redriveOf([new JoinedPull(redriven)], log),
				deliver: () => {
					handled++;
					return handling.promise;
				},
			});

			await subject.activate();

			await pollUntil(
				"every slot is taken",
				() => handled === subscription.slots,
				1_000,
				systemClock,
			);
			await elapsed(0, systemClock);
			const whileFull = [...log];
			handling.resolve();
			expect(whileFull).toEqual(["redrive 4"]);
		});

		it("parks a redriven delivery under the redrive stream's position", async () => {
			const parking = new ScriptedParkingPublisher();
			const parked = Promise.withResolvers<void>();
			const redrive = redriveOf([
				new ArrivingPull(Promise.resolve(new SpyJetStreamDelivery())),
			]);
			const subject = consumerOf([], {
				redrive,
				parking,
				deliver: async (msg) => {
					void msg.park(
						subscription.parkingAddress(),
						new Uint8Array([7]),
						new AbortController().signal,
					);
					parked.resolve();
				},
			});

			await subject.activate();
			await parked.promise;

			expect(parking.published.map(({ messageId }) => messageId)).toEqual([
				parkMessageId(subscription.parkingAddress(), {
					stream: "flume__orders__redrive",
					sequence: 7,
					storedAtMs: 1_700_000_000_123,
				}),
			]);
		});
	});

	describe("when its subscription is broadcast", () => {
		const broadcast = new Subscription({
			topic: new Topic("orders"),
			namespace: "shipping",
			name: "label.print",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Broadcast,
			leaseMs: 6_000,
		});

		async function deliveredOnce(
			deliver: (msg: DeliveredMessage) => Promise<void>,
			deletePosition?: () => Promise<void>,
		): Promise<void> {
			const subject = consumerOf(
				[new ArrivingPull(Promise.resolve(new SpyJetStreamDelivery()))],
				{ sub: broadcast, deliver, deletePosition },
			);
			await subject.activate();
		}

		it("ends as failed once the server denies a pull of the instance's own position", async () => {
			const statuses = new StatusFeed();
			const subject = consumerOf([], { sub: broadcast, statuses });
			await subject.activate();
			const denial = new PermissionViolationError(
				"Permissions Violation for Publish",
				"publish",
				`$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print__b__${instance.id}`,
			);

			await statuses.push({ type: "error", error: denial });

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "failed",
				cause: denial,
			});
		});

		it("delivers each message as the instance's own", async () => {
			const delivered = Promise.withResolvers<DeliveredMessage>();

			await deliveredOnce(async (msg) => delivered.resolve(msg));

			expect((await delivered.promise).instanceId).toBe(instance.id);
		});

		it("holds a delivery past the point a competing one is fenced", async () => {
			const delivered = Promise.withResolvers<DeliveredMessage>();
			await deliveredOnce(async (msg) => delivered.resolve(msg));
			const msg = await delivered.promise;

			clock.advance(4_001);

			expect(await msg.extend()).toBe("held");
		});

		it("deletes its position once the handlers in flight have finished", async () => {
			const log: string[] = [];
			const handling = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			await deliveredOnce(
				async () => {
					started.resolve();
					await handling.promise;
					log.push("handled");
				},
				async () => {
					log.push("deleted");
				},
			);
			await started.promise;

			const stopping = consumer.stop();
			handling.resolve();
			await stopping;

			expect(log).toEqual(["handled", "deleted"]);
		});
	});

	describe("when a competing subscription stops", () => {
		it("keeps its position for the other instances", async () => {
			const deleted: string[] = [];
			const subject = consumerOf([], {
				deletePosition: async () => {
					deleted.push("position");
				},
			});
			await subject.activate();

			await subject.stop();

			expect(deleted).toEqual([]);
		});
	});

	describe("when a topic pull fails with no word of why", () => {
		it("ends the subscription as lost once a lookup finds its consumer gone", async () => {
			const topic = new ScriptedPulls([
				new EndedPull(new PullStatusError(503, "")),
			]);
			topic.lookupFailure = consumerNotFound;
			const subject = consumerOf(topic);

			await subject.activate();

			await pollUntil(
				"the subscription ends",
				() => subject.lifetime.state.status === "terminal",
				1_000,
				systemClock,
			);
			expect(subject.lifetime.state).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});

		it("reports a failed read and keeps the subscription running when its consumer lookup fails for another cause", async () => {
			const topic = new ScriptedPulls([
				new EndedPull(new PullStatusError(503, "")),
			]);
			topic.lookupFailure = new RequestError("the lookup timed out");
			const subject = consumerOf(topic);
			const failures = readFailuresOf(subject);

			await subject.activate();

			await pollUntil(
				"the pull fails",
				() => failures.length === 1,
				1_000,
				systemClock,
			);
			expect([failures, subject.lifetime.state.status]).toEqual([
				[expect.any(PullStatusError)],
				"running",
			]);
		});
	});

	describe("when nobody confirms the settlement of its deliveries", () => {
		async function unconfirmed(
			topic: ScriptedPulls,
			settle: (msg: DeliveredMessage) => Promise<unknown>,
			statuses = new StatusFeed(),
		): Promise<NatsConsumer> {
			const delivery = new SpyJetStreamDelivery();
			delivery.answer = async () => {
				throw new SettlementUnconfirmedError();
			};
			topic.script.push(new ArrivingPull(Promise.resolve(delivery)));
			const settled = Promise.withResolvers<void>();
			const subject = consumerOf(topic, {
				statuses,
				deliver: async (msg) => {
					await settle(msg);
					settled.resolve();
				},
			});
			await subject.activate();
			await settled.promise;
			return subject;
		}

		it("ends the subscription as lost once a lookup finds its consumer gone", async () => {
			const topic = new ScriptedPulls();
			topic.lookupFailure = consumerNotFound;

			const subject = await unconfirmed(topic, (msg) => rejectionOf(msg.ack()));

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});

		it("looks its consumer up once for those that fail together, and stays running while it is there", async () => {
			const topic = new ScriptedPulls();

			const subject = await unconfirmed(topic, (msg) =>
				Promise.all([rejectionOf(msg.ack()), rejectionOf(msg.ack())]),
			);

			expect([topic.lookups, subject.lifetime.state.status]).toEqual([
				1,
				"running",
			]);
		});

		it("ends the subscription as lost when its consumer went after an earlier one failed", async () => {
			const topic = new ScriptedPulls();

			const subject = await unconfirmed(topic, async (msg) => {
				await rejectionOf(msg.ack());
				topic.lookupFailure = consumerNotFound;
				await rejectionOf(msg.ack());
			});

			expect(await subject.lifetime.terminal).toEqual(
				expect.objectContaining({ reason: "lost" }),
			);
		});

		it("ends the subscription as lost when a redriven delivery's is the consumer that is gone", async () => {
			const delivery = new SpyJetStreamDelivery();
			delivery.answer = async () => {
				throw new SettlementUnconfirmedError();
			};
			const redrive = redriveOf([new ArrivingPull(Promise.resolve(delivery))]);
			redrive.lookupFailure = consumerNotFound;
			const subject = consumerOf([], {
				redrive,
				deliver: async (msg) => {
					await rejectionOf(msg.ack());
				},
			});

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual(
				expect.objectContaining({ reason: "lost" }),
			);
		});

		it("looks nothing up while the connection is down", async () => {
			const topic = new ScriptedPulls();
			const statuses = new StatusFeed();

			await unconfirmed(
				topic,
				async (msg) => {
					await statuses.push(DISCONNECT);
					await rejectionOf(msg.ack());
				},
				statuses,
			);

			expect(topic.lookups).toBe(0);
		});

		it("looks nothing up once it has stopped", async () => {
			const topic = new ScriptedPulls();
			const held: DeliveredMessage[] = [];
			const subject = await unconfirmed(topic, async (msg) => {
				held.push(msg);
			});
			await subject.stop();

			await rejectionOf(held[0].ack());

			expect(topic.lookups).toBe(0);
		});
	});

	describe("when its redrive route is gone", () => {
		it("ends the subscription as lost", async () => {
			const subject = consumerOf([], {
				redrive: redriveOf([new EndedPull(consumerNotFound)]),
			});

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});
	});

	describe("when its redrive route does not answer", () => {
		it("goes on reading the topic, and pulls the redrive route again once its delay has passed", async () => {
			const redrive = redriveOf([new EndedPull(new TimeoutError())]);
			const waiting = new WaitingPull();
			const topic = new ScriptedPulls([
				new EndedPull(),
				new EndedPull(),
				waiting,
			]);
			const subject = consumerOf(topic, { redrive });
			const failures = readFailuresOf(subject);
			await subject.activate();
			await pulled(topic, 3);
			const sentWithinDelay = redrive.sent;

			clock.advance(FIRST_DELAY_MS);
			waiting.stop();

			await pulled(redrive, 2);
			expect([sentWithinDelay, failures]).toEqual([
				1,
				[expect.any(TimeoutError)],
			]);
		});

		it("waits for the first delay again after it has answered in between", async () => {
			const waiting = [new WaitingPull(), new WaitingPull(), new WaitingPull()];
			const topic = new ScriptedPulls([...waiting]);
			const redrive = redriveOf([
				new EndedPull(new TimeoutError()),
				new EndedPull(),
				new EndedPull(new TimeoutError()),
			]);
			await consumerOf(topic, { redrive }).activate();
			await pulled(topic, 1);
			clock.advance(FIRST_DELAY_MS);
			waiting[0].stop();
			await pulled(topic, 2);
			waiting[1].stop();
			await pulled(topic, 3);

			clock.advance(FIRST_DELAY_MS);
			waiting[2].stop();

			await pulled(redrive, 4);
		});
	});

	describe("when its lease is raised while it holds a delivery", () => {
		it("still extends the delivery after the old lease would have fenced it", async () => {
			const terms = { leaseMs: 6_000, removesAcknowledged: false };
			const delivered = Promise.withResolvers<DeliveredMessage>();
			await consumerOf(
				[new ArrivingPull(Promise.resolve(new SpyJetStreamDelivery()))],
				{ terms, deliver: async (msg) => delivered.resolve(msg) },
			).activate();
			const msg = await delivered.promise;

			terms.leaseMs = 60_000;
			clock.advance(6_000);

			expect(await msg.extend()).toBe("held");
		});
	});

	describe("when a delivery arrives late in its pull", () => {
		async function arrivedAfter({
			leaseMs,
			waitMs,
		}: {
			readonly leaseMs: number;
			readonly waitMs: number;
		}): Promise<DeliveredMessage> {
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const delivered = Promise.withResolvers<DeliveredMessage>();
			const pulls = new ScriptedPulls([new ArrivingPull(arrival.promise)]);
			const subject = consumerOf(pulls, {
				sub: new Subscription({
					topic: new Topic("orders"),
					namespace: "shipping",
					name: "label.print",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 3 }),
					delivery: DeliveryMode.Competing,
					leaseMs,
				}),
				deliver: async (msg) => delivered.resolve(msg),
			});
			await subject.activate();
			await pollUntil(
				"the pull is sent",
				() => pulls.sent === 1,
				1_000,
				systemClock,
			);

			clock.advance(waitMs);
			arrival.resolve(new SpyJetStreamDelivery());
			return delivered.promise;
		}

		it("counts its lease from when the pull was sent", async () => {
			const msg = await arrivedAfter({ leaseMs: 6_000, waitMs: 4_001 });

			expect(await msg.extend()).toBe("fenced");
		});

		it.each([MIN_LEASE_MS, 6_000, 60_000, MAX_LEASE_MS])(
			"extends a delivery that arrived as its pull expired, a third of a %p ms lease after it arrived",
			async (leaseMs) => {
				const msg = await arrivedAfter({
					leaseMs,
					waitMs: pullExpiryMs(leaseMs),
				});
				clock.advance(extensionIntervalMs(leaseMs));

				expect(await msg.extend()).toBe("held");
			},
		);
	});
});

describe(pullExpiryMs, () => {
	it.each([
		{ leaseMs: MIN_LEASE_MS, expiryMs: MIN_PULL_EXPIRY_MS },
		{ leaseMs: 12_000, expiryMs: 2_000 },
		{ leaseMs: MAX_LEASE_MS, expiryMs: MAX_PULL_EXPIRY_MS },
	])(
		"pulls for $expiryMs ms under a $leaseMs ms lease",
		({ leaseMs, expiryMs }) => {
			expect(pullExpiryMs(leaseMs)).toBe(expiryMs);
		},
	);

	it.each([MIN_LEASE_MS, 5_999, 6_000, MAX_LEASE_MS])(
		"ends a pull before the first extension of a %i ms lease",
		(leaseMs) => {
			expect(pullExpiryMs(leaseMs)).toBeLessThan(extensionIntervalMs(leaseMs));
		},
	);
});
