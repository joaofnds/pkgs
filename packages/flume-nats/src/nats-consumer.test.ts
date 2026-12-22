import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	extensionIntervalMs,
	FlumeInstance,
	MAX_LEASE_MS,
	ParkingLostError,
	RetryPolicy,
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
import {
	ConsumerNotification,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamError,
	JsMsg,
} from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import {
	MAX_PULL_EXPIRY_MS,
	MIN_PULL_EXPIRY_MS,
	NatsConsumer,
	Pull,
	PullSource,
	pullExpiryMs,
} from "./nats-consumer";
import { JetStreamDelivery } from "./nats-delivered-message";
import { parkMessageId } from "./nats-names";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ScriptedParkingPublisher } from "./test-support/scripted-parking-publisher";
import { SpyJetStreamDelivery } from "./test-support/spy-jet-stream-delivery";
import { StatusFeed } from "./test-support/status-feed";

const systemClock = new SystemClock();

class EndedPull implements Pull {
	constructor(
		private readonly failure?: unknown,
		private readonly notices: readonly ConsumerNotification[] = [],
	) {}

	[Symbol.asyncIterator](): AsyncIterator<JsMsg> {
		return {
			next: async () => {
				if (this.failure !== undefined) throw this.failure;
				return { done: true, value: undefined };
			},
		};
	}

	async *status(): AsyncIterable<ConsumerNotification> {
		yield* this.notices;
	}

	stop(): void {}
}

class WaitingPull implements Pull {
	private readonly stopped = Promise.withResolvers<void>();

	constructor(private readonly onStop: () => void = () => {}) {}

	[Symbol.asyncIterator](): AsyncIterator<JsMsg> {
		return this.endOnStop();
	}

	status(): AsyncIterable<ConsumerNotification> {
		return { [Symbol.asyncIterator]: () => this.endOnStop() };
	}

	private endOnStop<T>(): AsyncIterator<T> {
		return {
			next: async () => {
				await this.stopped.promise;
				return { done: true, value: undefined };
			},
		};
	}

	stop(): void {
		this.onStop();
		this.stopped.resolve();
	}
}

class ArrivingPull implements Pull {
	constructor(private readonly arrival: Promise<JetStreamDelivery>) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		yield await this.arrival;
	}

	async *status(): AsyncIterable<ConsumerNotification> {}

	stop(): void {}
}

class ScriptedPulls implements PullSource {
	fetched = 0;
	lookupFailure: unknown;

	constructor(
		private readonly script: Pull[],
		private readonly log: string[] = [],
		private readonly route = "topic",
		private readonly exhausted: () => Pull = () => new WaitingPull(),
	) {}

	async fetch({ max_messages }: { max_messages: number }): Promise<Pull> {
		this.fetched++;
		this.log.push(`${this.route} ${max_messages}`);
		return this.script.shift() ?? this.exhausted();
	}

	async info(): Promise<unknown> {
		if (this.lookupFailure !== undefined) throw this.lookupFailure;
		return {};
	}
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
			deliver = async () => {},
			flush = async () => {},
			parking = new ScriptedParkingPublisher(),
			redrive = redriveOf(),
			deletePosition = async () => {},
		}: {
			statuses?: StatusFeed;
			sub?: Subscription;
			deliver?: (msg: DeliveredMessage) => Promise<void>;
			flush?: () => Promise<void>;
			parking?: ScriptedParkingPublisher;
			redrive?: ScriptedPulls;
			deletePosition?: () => Promise<void>;
		} = {},
	): NatsConsumer {
		const topic = {
			source: pulls instanceof ScriptedPulls ? pulls : new ScriptedPulls(pulls),
			origin: { stream: "flume__orders", createdMs: 1_000 },
		};
		consumer = new NatsConsumer({
			sub,
			terms: { leaseMs: sub.leaseMs, removesAcknowledged: false },
			deliver,
			routes:
				sub.delivery === DeliveryMode.Broadcast
					? { topic }
					: {
							topic,
							redrive: {
								source: redrive,
								origin: { stream: "flume__orders__redrive", createdMs: 2_000 },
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
		const turnedAway = new JetStreamError("exceeded maxwaiting");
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
			new EndedPull(new JetStreamError("heartbeats missed")),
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
		await statuses.push({ type: "disconnect", server: "127.0.0.1:4222" });

		await statuses.push({ type: "reconnect", server: "127.0.0.1:4222" });

		await pollUntil(
			"the second pull is fetched",
			() => pulls.fetched >= 2,
			1_000,
			systemClock,
		);
	});

	it("stops while it pauses after a failed pull", async () => {
		const subject = consumerOf([
			new EndedPull(new JetStreamError("exceeded maxwaiting")),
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

	it("pauses for the first delay again after a completed pull ends a run of failures", async () => {
		const failed = () =>
			new EndedPull(new JetStreamError("exceeded maxwaiting"));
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
		clock.advance(125);
		await pollUntil(
			"the second pull is fetched",
			() => pulls.fetched === 2,
			1_000,
			systemClock,
		);
		clock.advance(250);
		await pollUntil(
			"the fourth pull is fetched",
			() => pulls.fetched === 4,
			1_000,
			systemClock,
		);

		clock.advance(125);

		await pollUntil(
			"the fifth pull is fetched",
			() => pulls.fetched >= 5,
			1_000,
			systemClock,
		);
	});

	it.each([
		{
			failure: "a pull reporting its consumer deleted",
			cause: new JetStreamError("consumer deleted"),
			notices: [
				{
					type: "consumer_deleted",
					code: 409,
					description: "consumer deleted",
				} satisfies ConsumerNotification,
			],
			ending: {
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			},
		},
		{
			failure: "a closed connection",
			cause: new ClosedConnectionError(),
			notices: [],
			ending: {
				status: "terminal",
				reason: "failed",
				cause: expect.any(ClosedConnectionError),
			},
		},
	])(
		"ends the subscription after $failure as $ending.reason",
		async ({ cause, notices, ending }) => {
			const subject = consumerOf([new EndedPull(cause, notices)]);

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual(ending);
		},
	);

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
				() => pulls.fetched === 1,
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
			await statuses.push({ type: "disconnect", server: "127.0.0.1:4222" });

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
					void msg.park(subscription.parkingAddress(), new Uint8Array([7]));
					parked.resolve();
				},
			});

			await subject.activate();
			await parked.promise;

			expect(parking.published.map(({ messageId }) => messageId)).toEqual([
				parkMessageId(subscription.parkingAddress(), {
					stream: "flume__orders__redrive",
					createdMs: 2_000,
					sequence: 7,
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
				new EndedPull(new JetStreamError("no responders")),
			]);
			topic.lookupFailure = new JetStreamApiError({
				err_code: JetStreamApiCodes.ConsumerNotFound,
				code: 404,
				description: "consumer not found",
			});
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
				new EndedPull(new JetStreamError("no responders")),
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
				[expect.any(JetStreamError)],
				"running",
			]);
		});
	});

	describe("when its redrive route is gone", () => {
		it("ends the subscription as lost", async () => {
			const subject = consumerOf([], {
				redrive: redriveOf([
					new EndedPull(
						new JetStreamApiError({
							err_code: JetStreamApiCodes.ConsumerNotFound,
							code: 404,
							description: "consumer not found",
						}),
					),
				]),
			});

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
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
				() => pulls.fetched === 1,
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
