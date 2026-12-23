import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	extensionIntervalMs,
	MAX_LEASE_MS,
	ParkingLostError,
	SystemClock,
	TopologyLostError,
} from "@joaofnds/flume";
import { FakeClock, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { elapsed, pollUntil, rejectionOf } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	PermissionViolationError,
	RequestError,
	Status,
	TimeoutError,
} from "@nats-io/transport-node";
import { NatsConsumer } from "./nats-consumer";
import { JetStreamDelivery } from "./nats-delivered-message";
import { parkMessageId } from "./nats-names";
import { pullExpiryMs } from "./pull-expiry";
import { PullStatusError } from "./pull-status-error";
import { arrivedPull } from "./test-support/arrived-pull";
import { FakeStatusFeed } from "./test-support/fake-status-feed";
import { labelPrintSubscription } from "./test-support/label-print-subscription";
import { NatsConsumerHarness } from "./test-support/nats-consumer-harness";
import { pullsSent } from "./test-support/pulls-sent";
import { ReadFailures } from "./test-support/read-failures";
import { ReceivedDelivery } from "./test-support/received-delivery";
import { redriveOf } from "./test-support/redrive-of";
import { ScriptedParkingPublisher } from "./test-support/scripted-parking-publisher";
import { ScriptedPulls } from "./test-support/scripted-pulls";
import { SettlingDelivery } from "./test-support/settling-delivery";
import { SpyJetStreamDelivery } from "./test-support/spy-jet-stream-delivery";
import { StubArrivingPull } from "./test-support/stub-arriving-pull";
import { StubEndedPull } from "./test-support/stub-ended-pull";
import { StubJoinedPull } from "./test-support/stub-joined-pull";
import { StubWaitingPull } from "./test-support/stub-waiting-pull";
import { turnedAwayPull } from "./test-support/turned-away-pull";
import { unconfirmedDelivery } from "./test-support/unconfirmed-delivery";

const systemClock = new SystemClock();
const DISCONNECT: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const RECONNECT: Status = { type: "reconnect", server: "127.0.0.1:4222" };
const unbounded = new AbortController().signal;
const FRAME = new Uint8Array([7]);
const FIRST_DELAY_MS = 125;
const MAX_RECONNECT_DELAY_MS = 10_000;

const consumerNotFound = new JetStreamApiError({
	err_code: JetStreamApiCodes.ConsumerNotFound,
	code: 404,
	description: "consumer not found",
});

const subscription = labelPrintSubscription();

describe(NatsConsumer, () => {
	let consumers: NatsConsumerHarness;
	let clock: FakeClock;

	beforeEach(() => {
		consumers = new NatsConsumerHarness();
		clock = consumers.clock;
	});

	afterEach(() => consumers.stop());

	it("reports a pull the server turned away as a failed read and keeps the subscription running", async () => {
		const turnedAway = new PullStatusError(409, "Exceeded MaxWaiting");
		const subject = consumers.open({
			topic: new ScriptedPulls([
				new StubEndedPull(turnedAway),
				new StubEndedPull(),
			]),
		});
		const failures = new ReadFailures(subject);

		await subject.activate();

		await failures.first();

		expect([failures.causes, subject.lifetime.state.status]).toEqual([
			[turnedAway],
			"running",
		]);
	});

	it("pulls again as soon as the connection is back instead of waiting out its pause", async () => {
		const statuses = new FakeStatusFeed();
		const pulls = new ScriptedPulls([
			new StubEndedPull(new TimeoutError()),
			new StubEndedPull(),
		]);
		const subject = consumers.open({ topic: pulls, statuses });
		const failures = new ReadFailures(subject);
		await subject.activate();
		await failures.first();
		await statuses.push(DISCONNECT);

		await statuses.push(RECONNECT);

		await pollUntil(
			"the second pull is fetched",
			() => pulls.sent >= 2,
			1_000,
			systemClock,
		);
	});

	it("pulls for its only slot again while the server has yet to confirm the last acknowledgement", async () => {
		const confirmed = Promise.withResolvers<void>();
		const delivery = new SpyJetStreamDelivery();
		delivery.answerWith(() => confirmed.promise);
		const pulls = new ScriptedPulls([arrivedPull(delivery)]);
		const subject = consumers.open({
			topic: pulls,
			sub: labelPrintSubscription({ slots: 1 }),
			deliver: (msg) => msg.ack(),
		});

		await subject.activate();

		await pullsSent(pulls, 2);
		confirmed.resolve();
	});

	it("stops while it pauses after a failed pull", async () => {
		const subject = consumers.open({
			topic: new ScriptedPulls([turnedAwayPull()]),
		});
		const failures = new ReadFailures(subject);
		await subject.activate();
		await failures.first();

		await subject.stop();

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("reads on, and stops, while the server has yet to say whether its consumer is gone", async () => {
		const pulls = new ScriptedPulls([new StubEndedPull(new TimeoutError())]);
		pulls.holdLookupsUntil(new Promise(() => {}));
		const subject = consumers.open({ topic: pulls });
		await subject.activate();
		await pollUntil(
			"the lookup is sent",
			() => pulls.lookups === 1,
			1_000,
			systemClock,
		);

		clock.advance(FIRST_DELAY_MS);
		await pullsSent(pulls, 2);
		await subject.stop();

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("reports no failed read once it has stopped", async () => {
		const pulls = new ScriptedPulls([new StubEndedPull(new TimeoutError())]);
		const lookup = Promise.withResolvers<void>();
		pulls.holdLookupsUntil(lookup.promise);
		const subject = consumers.open({ topic: pulls });
		const failures = new ReadFailures(subject);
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

		expect(failures.causes).toEqual([]);
	});

	it("stops at once when its pull fails as it stops", async () => {
		const arrival = Promise.withResolvers<JetStreamDelivery>();
		const pulls = new ScriptedPulls([new StubArrivingPull(arrival.promise)]);
		const subject = consumers.open({ topic: pulls });
		await subject.activate();
		await pullsSent(pulls, 1);

		const stopping = subject.stop();
		arrival.reject(new TimeoutError());
		await stopping;

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("pauses for the first delay again after a completed pull ends a run of failures", async () => {
		const pulls = new ScriptedPulls([
			turnedAwayPull(),
			turnedAwayPull(),
			new StubEndedPull(),
			turnedAwayPull(),
			new StubEndedPull(),
		]);
		const subject = consumers.open({ topic: pulls });
		const failures = new ReadFailures(subject);
		await subject.activate();
		await failures.first();
		clock.advance(FIRST_DELAY_MS);
		await pullsSent(pulls, 2);
		clock.advance(250);
		await pullsSent(pulls, 4);

		clock.advance(FIRST_DELAY_MS);

		await pollUntil(
			"the fifth pull is fetched",
			() => pulls.sent >= 5,
			1_000,
			systemClock,
		);
	});

	it("ends the subscription as failed when the connection closed", async () => {
		const subject = consumers.open({
			topic: new ScriptedPulls([
				new StubEndedPull(new ClosedConnectionError()),
			]),
		});

		await subject.activate();

		expect(await subject.lifetime.terminal).toEqual({
			status: "terminal",
			reason: "failed",
			cause: expect.any(ClosedConnectionError),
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
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({ statuses });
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
		const statuses = new FakeStatusFeed();
		const subject = consumers.open({ statuses });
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

	describe("when the connection drops while a pull waits", () => {
		it("ends the pull, and sends no other until the connection is back", async () => {
			const statuses = new FakeStatusFeed();
			const log: string[] = [];
			const pulls = new ScriptedPulls(
				[new StubWaitingPull(() => log.push("stopped"))],
				log,
			);
			await consumers.open({ topic: pulls, statuses }).activate();
			await pullsSent(pulls, 1);

			await statuses.push(DISCONNECT);
			clock.advance(MAX_RECONNECT_DELAY_MS);
			log.push("back");
			await statuses.push(RECONNECT);
			await pullsSent(pulls, 2);

			expect(log).toEqual(["topic 4", "stopped", "back", "topic 4"]);
		});

		it("sends no topic pull after its redrive pull until the connection is back", async () => {
			const statuses = new FakeStatusFeed();
			const log: string[] = [];
			const redrive = redriveOf([new StubWaitingPull()], log);
			const topic = new ScriptedPulls([], log);
			await consumers.open({ topic, statuses, redrive }).activate();
			await pullsSent(redrive, 1);

			await statuses.push(DISCONNECT);
			log.push("back");
			await statuses.push(RECONNECT);
			await pullsSent(topic, 1);

			expect(log).toEqual(["redrive 4", "back", "topic 4"]);
		});

		it("reports no failed read for a pull that fails with it", async () => {
			const statuses = new FakeStatusFeed();
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const pulls = new ScriptedPulls([new StubArrivingPull(arrival.promise)]);
			const subject = consumers.open({ topic: pulls, statuses });
			const failures = new ReadFailures(subject);
			await subject.activate();
			await pullsSent(pulls, 1);
			await statuses.push(DISCONNECT);

			arrival.reject(new TimeoutError());
			await statuses.push(RECONNECT);
			await pullsSent(pulls, 2);

			expect(failures.causes).toEqual([]);
		});
	});

	describe("when stopped", () => {
		it("resolves once the server has dropped its pull", async () => {
			const events: string[] = [];
			const confirmed = Promise.withResolvers<void>();
			const pulls = new ScriptedPulls([
				new StubWaitingPull(() => events.push("pull stopped")),
			]);
			const subject = consumers.open({
				topic: pulls,
				flush: async () => {
					events.push("flush sent");
					await confirmed.promise;
					events.push("server confirmed");
				},
			});
			await subject.activate();
			await pullsSent(pulls, 1);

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
			const statuses = new FakeStatusFeed();
			let flushes = 0;
			const subject = consumers.open({
				topic: new ScriptedPulls([new StubWaitingPull()]),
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
			const subject = consumers.open({
				topic: new ScriptedPulls([new StubWaitingPull()]),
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
		let parking: ScriptedParkingPublisher;
		let park: SettlingDelivery;
		let subject: NatsConsumer;

		beforeEach(async () => {
			parking = new ScriptedParkingPublisher();
			park = new SettlingDelivery((msg) =>
				rejectionOf(msg.park(FRAME, unbounded)),
			);
			subject = consumers.open({
				topic: new ScriptedPulls([arrivedPull()]),
				parking,
				deliver: park.deliver,
			});
			await subject.activate();
			await park.started;
		});

		it("ends the subscription as lost when its parking stream is gone", async () => {
			const lost = new ParkingLostError();

			parking.refuse(lost);
			await park.settled;

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: lost,
			});
		});

		it("keeps the subscription running when the server refused it for another cause", async () => {
			parking.refuse(new Error("parking refused"));
			await park.settled;

			expect(subject.lifetime.state.status).toBe("running");
		});
	});

	describe("when its redrive route holds messages", () => {
		it("pulls from it first, for every free slot, then pulls the topic for the slots left", async () => {
			const log: string[] = [];
			const redrive = redriveOf([arrivedPull()], log);
			const handling = Promise.withResolvers<void>();
			const subject = consumers.open({
				topic: new ScriptedPulls([], log),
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
			const redriven = Array.from({ length: subscription.slots }, () =>
				arrivedPull(),
			);
			const handling = Promise.withResolvers<void>();
			let handled = 0;
			const subject = consumers.open({
				topic: new ScriptedPulls([], log),
				redrive: redriveOf([new StubJoinedPull(redriven)], log),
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

		it("pulls from it again before it pulls the topic again", async () => {
			const log: string[] = [];

			await consumers
				.open({
					topic: new ScriptedPulls([new StubEndedPull()], log),
					redrive: redriveOf([arrivedPull()], log),
				})
				.activate();

			await pollUntil(
				"the topic is pulled twice",
				() => log.length === 4,
				1_000,
				systemClock,
			);

			expect(log).toEqual(["redrive 4", "topic 4", "redrive 4", "topic 4"]);
		});

		it("parks a redriven delivery under the redrive stream's position", async () => {
			const parking = new ScriptedParkingPublisher();
			const park = new SettlingDelivery((msg) => msg.park(FRAME, unbounded));
			const subject = consumers.open({
				redrive: redriveOf([arrivedPull()]),
				parking,
				deliver: park.deliver,
			});

			await subject.activate();
			await park.started;
			parking.confirm();

			expect(parking.published.map(({ messageId }) => messageId)).toEqual([
				parkMessageId(subscription, {
					stream: "flume__orders__redrive",
					sequence: 7,
					storedAtServerMs: 1_700_000_000_123,
				}),
			]);
		});
	});

	describe("when its subscription is broadcast", () => {
		const broadcast = labelPrintSubscription({
			delivery: DeliveryMode.Broadcast,
			leaseMs: 6_000,
		});

		it("ends as failed once the server denies a pull of the instance's own position", async () => {
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({ sub: broadcast, statuses });
			await subject.activate();
			const denial = new PermissionViolationError(
				"Permissions Violation for Publish",
				"publish",
				`$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print__b__${consumers.instance.id}`,
			);

			await statuses.push({ type: "error", error: denial });

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "failed",
				cause: denial,
			});
		});

		it("delivers each message as the instance's own", async () => {
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new ScriptedPulls([arrivedPull()]),
				sub: broadcast,
				deliver: delivery.receive,
			});

			await subject.activate();

			expect((await delivery.message).instanceId).toBe(consumers.instance.id);
		});

		it("holds a delivery past the point a competing one is fenced", async () => {
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new ScriptedPulls([arrivedPull()]),
				sub: broadcast,
				deliver: delivery.receive,
			});
			await subject.activate();
			const msg = await delivery.message;

			clock.advance(4_001);

			expect(await msg.extend()).toBe("held");
		});

		it("deletes its position once the handlers in flight have finished", async () => {
			const log: string[] = [];
			const handling = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const subject = consumers.open({
				topic: new ScriptedPulls([arrivedPull()]),
				sub: broadcast,
				deliver: async () => {
					started.resolve();
					await handling.promise;
					log.push("handled");
				},
				deletePosition: async () => {
					log.push("deleted");
				},
			});
			await subject.activate();
			await started.promise;

			const stopping = subject.stop();
			handling.resolve();
			await stopping;

			expect(log).toEqual(["handled", "deleted"]);
		});

		it("stops without deleting its position while disconnected, since the server deletes an unread one itself", async () => {
			const statuses = new FakeStatusFeed();
			const deleted: string[] = [];
			const subject = consumers.open({
				sub: broadcast,
				statuses,
				deletePosition: async () => {
					deleted.push("position");
				},
			});
			await subject.activate();
			await statuses.push(DISCONNECT);

			await subject.stop();

			expect(deleted).toEqual([]);
		});

		describe("when the server refuses to delete its position", () => {
			const refusal = new RequestError("connection disconnected");
			let subject: NatsConsumer;
			let failures: ReadFailures;

			beforeEach(async () => {
				subject = consumers.open({
					sub: broadcast,
					deletePosition: async () => {
						throw refusal;
					},
				});
				failures = new ReadFailures(subject);
				await subject.activate();
			});

			it("stops", async () => {
				await subject.stop();

				expect(subject.lifetime.state.status).toBe("stopped");
			});

			it("reports the refusal as a failed read", async () => {
				await subject.stop();

				expect(failures.causes).toEqual([refusal]);
			});
		});
	});

	describe("when a competing subscription stops", () => {
		it("keeps its position for the other instances", async () => {
			const deleted: string[] = [];
			const subject = consumers.open({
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
				new StubEndedPull(new PullStatusError(503, "")),
			]);
			topic.failLookups(consumerNotFound);
			const subject = consumers.open({ topic });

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
				new StubEndedPull(new PullStatusError(503, "")),
			]);
			topic.failLookups(new RequestError("the lookup timed out"));
			const subject = consumers.open({ topic });
			const failures = new ReadFailures(subject);

			await subject.activate();

			await failures.first();

			expect([failures.causes, subject.lifetime.state.status]).toEqual([
				[expect.any(PullStatusError)],
				"running",
			]);
		});
	});

	describe("when nobody confirms the settlement of its deliveries", () => {
		it("ends the subscription as lost once a lookup finds its consumer gone", async () => {
			const topic = new ScriptedPulls([arrivedPull(unconfirmedDelivery())]);
			topic.failLookups(consumerNotFound);
			const settlement = new SettlingDelivery((msg) => rejectionOf(msg.ack()));
			const subject = consumers.open({ topic, deliver: settlement.deliver });

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});

		it("looks its consumer up once for those that fail together, and stays running while it is there", async () => {
			const topic = new ScriptedPulls([arrivedPull(unconfirmedDelivery())]);
			const settlement = new SettlingDelivery((msg) =>
				Promise.all([rejectionOf(msg.ack()), rejectionOf(msg.ack())]),
			);
			const subject = consumers.open({ topic, deliver: settlement.deliver });

			await subject.activate();
			await settlement.settled;

			expect([topic.lookups, subject.lifetime.state.status]).toEqual([
				1,
				"running",
			]);
		});

		it("ends the subscription as lost when its consumer went after an earlier one failed", async () => {
			const topic = new ScriptedPulls([arrivedPull(unconfirmedDelivery())]);
			const settlement = new SettlingDelivery(async (msg) => {
				await rejectionOf(msg.ack());
				topic.failLookups(consumerNotFound);
				await rejectionOf(msg.ack());
			});
			const subject = consumers.open({ topic, deliver: settlement.deliver });

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual(
				expect.objectContaining({ reason: "lost" }),
			);
		});

		it("ends the subscription as lost when a redriven delivery's is the consumer that is gone", async () => {
			const redrive = redriveOf([arrivedPull(unconfirmedDelivery())]);
			redrive.failLookups(consumerNotFound);
			const settlement = new SettlingDelivery((msg) => rejectionOf(msg.ack()));
			const subject = consumers.open({ redrive, deliver: settlement.deliver });

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual(
				expect.objectContaining({ reason: "lost" }),
			);
		});

		it("looks nothing up while the connection is down", async () => {
			const topic = new ScriptedPulls([arrivedPull(unconfirmedDelivery())]);
			const statuses = new FakeStatusFeed();
			const settlement = new SettlingDelivery(async (msg) => {
				await statuses.push(DISCONNECT);
				await rejectionOf(msg.ack());
			});
			const subject = consumers.open({
				topic,
				statuses,
				deliver: settlement.deliver,
			});

			await subject.activate();
			await settlement.settled;

			expect(topic.lookups).toBe(0);
		});

		it("looks nothing up once it has stopped", async () => {
			const topic = new ScriptedPulls([arrivedPull(unconfirmedDelivery())]);
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({ topic, deliver: delivery.receive });
			await subject.activate();
			const msg = await delivery.message;
			await subject.stop();

			await rejectionOf(msg.ack());

			expect(topic.lookups).toBe(0);
		});
	});

	describe("when its redrive route is gone", () => {
		it("ends the subscription as lost", async () => {
			const subject = consumers.open({
				redrive: redriveOf([new StubEndedPull(consumerNotFound)]),
			});

			await subject.activate();

			expect(await subject.lifetime.terminal).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});
	});

	describe("when its redrive route is empty", () => {
		it("goes on reading the topic, and pulls the redrive route again once a second has passed", async () => {
			const waiting = new StubWaitingPull();
			const topic = new ScriptedPulls([
				new StubEndedPull(),
				new StubEndedPull(),
				waiting,
			]);
			const redrive = redriveOf();
			await consumers.open({ topic, redrive }).activate();
			await pullsSent(topic, 3);
			const sentWithinSecond = redrive.sent;

			clock.advance(1_000);
			waiting.stop();
			await pullsSent(redrive, 2);

			expect(sentWithinSecond).toBe(1);
		});
	});

	describe("when its redrive route does not answer", () => {
		it("goes on reading the topic, and pulls the redrive route again once its delay has passed", async () => {
			const redrive = redriveOf([new StubEndedPull(new TimeoutError())]);
			const waiting = new StubWaitingPull();
			const topic = new ScriptedPulls([
				new StubEndedPull(),
				new StubEndedPull(),
				waiting,
			]);
			const subject = consumers.open({ topic, redrive });
			const failures = new ReadFailures(subject);
			await subject.activate();
			await pullsSent(topic, 3);
			const sentWithinDelay = redrive.sent;

			clock.advance(FIRST_DELAY_MS);
			waiting.stop();

			await pullsSent(redrive, 2);

			expect([sentWithinDelay, failures.causes]).toEqual([
				1,
				[expect.any(TimeoutError)],
			]);
		});
	});

	describe("when its lease is raised while it holds a delivery", () => {
		it("still extends the delivery after the old lease would have fenced it", async () => {
			const terms = { leaseMs: 6_000, removesAcknowledged: false };
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new ScriptedPulls([arrivedPull()]),
				terms,
				deliver: delivery.receive,
			});
			await subject.activate();
			const msg = await delivery.message;

			terms.leaseMs = 60_000;
			clock.advance(6_000);

			expect(await msg.extend()).toBe("held");
		});
	});

	describe("when a delivery arrives late in its pull", () => {
		it("counts its lease from when the pull was sent", async () => {
			const msg = await consumers.deliveredLate({
				leaseMs: 6_000,
				waitMs: 4_001,
			});

			expect(await msg.extend()).toBe("fenced");
		});

		it.each([MIN_LEASE_MS, 6_000, 60_000, MAX_LEASE_MS])(
			"extends a delivery that arrived as its pull expired, a third of a %p ms lease after it arrived",
			async (leaseMs) => {
				const msg = await consumers.deliveredLate({
					leaseMs,
					waitMs: pullExpiryMs(leaseMs),
				});
				clock.advance(extensionIntervalMs(leaseMs));

				expect(await msg.extend()).toBe("held");
			},
		);
	});
});
