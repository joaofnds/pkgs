import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	DeliveryMode,
	ParkingLostError,
	TopologyLostError,
} from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import {
	DeliveredMessage,
	extensionIntervalMs,
	MAX_LEASE_MS,
} from "@joaofnds/flume/adapter";
import { consumerTerms, MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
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
import { ReadFailures } from "./test-support/read-failures";
import { ReceivedDelivery } from "./test-support/received-delivery";
import { redriveOf } from "./test-support/redrive-of";
import { SettlingDelivery } from "./test-support/settling-delivery";
import { SpyJetStreamDelivery } from "./test-support/spy-jet-stream-delivery";
import { SpyParkingPublisher } from "./test-support/spy-parking-publisher";
import { SpyPulls } from "./test-support/spy-pulls";
import { StubArrivingPull } from "./test-support/stub-arriving-pull";
import { StubEndedPull } from "./test-support/stub-ended-pull";
import { StubInTransitPull } from "./test-support/stub-in-transit-pull";
import { StubJoinedPull } from "./test-support/stub-joined-pull";
import { StubUnconfirmedPull } from "./test-support/stub-unconfirmed-pull";
import { StubWaitingPull } from "./test-support/stub-waiting-pull";
import { turnedAwayPull } from "./test-support/turned-away-pull";
import { unconfirmedDelivery } from "./test-support/unconfirmed-delivery";

const DISCONNECT: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const RECONNECT: Status = { type: "reconnect", server: "127.0.0.1:4222" };
const unbounded = new AbortController().signal;
const FRAME = new Uint8Array([7]);
const FIRST_DELAY_MS = 125;
const SECOND_DELAY_MS = 2 * FIRST_DELAY_MS;
const MAX_RECONNECT_DELAY_MS = 10_000;

const consumerNotFound = new JetStreamApiError({
	err_code: JetStreamApiCodes.ConsumerNotFound,
	code: 404,
	description: "consumer not found",
});

const FENCED_AFTER_MS = 4_001;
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
			topic: new SpyPulls([new StubEndedPull(turnedAway), new StubEndedPull()]),
		});
		const failures = new ReadFailures(subject);

		await subject.activate();
		await nextTurn();

		expect([failures.causes, subject.lifetime.state.status]).toEqual([
			[turnedAway],
			"running",
		]);
	});

	it("pulls again as soon as the connection is back instead of waiting out its pause", async () => {
		const statuses = new FakeStatusFeed();
		const pulls = new SpyPulls([new StubEndedPull(new TimeoutError())]);
		await consumers.open({ topic: pulls, statuses }).activate();
		await nextTurn();
		await statuses.push(DISCONNECT);

		await statuses.push(RECONNECT);

		expect(pulls.sent).toBe(2);
	});

	it("pulls for its only slot again while the server has yet to confirm the last acknowledgement", async () => {
		const confirmed = Promise.withResolvers<void>();
		const delivery = new SpyJetStreamDelivery();
		delivery.answerWith(() => confirmed.promise);
		const pulls = new SpyPulls([arrivedPull(delivery)]);
		const subject = consumers.open({
			topic: pulls,
			sub: labelPrintSubscription({ slots: 1 }),
			deliver: (msg) => msg.ack(),
		});

		await subject.activate();
		await nextTurn();
		const sentUnconfirmed = pulls.sent;
		confirmed.resolve();

		expect(sentUnconfirmed).toBe(2);
	});

	it("stops while it pauses after a failed pull", async () => {
		const subject = consumers.open({
			topic: new SpyPulls([turnedAwayPull()]),
		});
		await subject.activate();
		await nextTurn();

		await subject.stop();

		expect(subject.lifetime.state.status).toBe("stopped");
	});

	it("leaves no timer once it stopped while paused", async () => {
		const subject = consumers.open({ topic: new SpyPulls([turnedAwayPull()]) });
		await subject.activate();
		await nextTurn();

		await subject.stop();

		expect(clock.pendingTimers).toBe(0);
	});

	it("reports no failed read once it has stopped", async () => {
		const pulls = new SpyPulls([new StubEndedPull(new TimeoutError())]);
		const lookup = Promise.withResolvers<void>();
		pulls.holdLookupsUntil(lookup.promise);
		const subject = consumers.open({ topic: pulls });
		const failures = new ReadFailures(subject);
		await subject.activate();
		await nextTurn();

		await subject.stop();
		lookup.resolve();
		await nextTurn();

		expect(failures.causes).toEqual([]);
	});

	it("pauses for the first delay again after a completed pull ends a run of failures", async () => {
		const pulls = new SpyPulls([
			turnedAwayPull(),
			turnedAwayPull(),
			new StubEndedPull(),
			turnedAwayPull(),
		]);
		await consumers.open({ topic: pulls }).activate();
		await nextTurn();
		clock.advance(FIRST_DELAY_MS);
		await nextTurn();
		clock.advance(SECOND_DELAY_MS);
		await nextTurn();
		const sentBeforePause = pulls.sent;

		clock.advance(FIRST_DELAY_MS);
		await nextTurn();

		expect([sentBeforePause, pulls.sent]).toEqual([4, 5]);
	});

	it.each([
		"$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print",
		"$JS.API.CONSUMER.MSG.NEXT.flume__orders__redrive.shipping__label_print",
		"$JS.ACK.flume__orders.shipping__label_print.1.7.1.1700000000000000000.0",
		"$JS.ACK.flume__orders__redrive.shipping__label_print.1.7.1.1700000000000000000.0",
	])(
		"ends the subscription for want of a permission once the server denies a publish to %s",
		async (denied) => {
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({ statuses });
			await subject.activate();
			const denial = new PermissionViolationError("denied", "publish", denied);

			await statuses.push({ type: "error", error: denial });

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "permission",
				cause: denial,
			});
		},
	);

	describe("when the server has yet to say whether its consumer is gone", () => {
		let pulls: SpyPulls;
		let subject: NatsConsumer;

		beforeEach(async () => {
			pulls = new SpyPulls([new StubEndedPull(new TimeoutError())]);
			pulls.holdLookupsUntil(new Promise(() => {}));
			subject = consumers.open({ topic: pulls });
			await subject.activate();
			await nextTurn();
		});

		it("reads on once its pause has passed", async () => {
			clock.advance(FIRST_DELAY_MS);
			await nextTurn();

			expect(pulls.sent).toBe(2);
		});

		it("stops", async () => {
			await subject.stop();

			expect(subject.lifetime.state.status).toBe("stopped");
		});
	});

	describe("when the connection drops while a pull waits", () => {
		it("ends the pull, and sends no other until the connection is back", async () => {
			const statuses = new FakeStatusFeed();
			const log: string[] = [];
			const pulls = new SpyPulls(
				[new StubWaitingPull(() => log.push("stopped"))],
				log,
			);
			await consumers.open({ topic: pulls, statuses }).activate();
			await nextTurn();

			await statuses.push(DISCONNECT);
			clock.advance(MAX_RECONNECT_DELAY_MS);
			log.push("back");
			await statuses.push(RECONNECT);
			await nextTurn();

			expect(log).toEqual(["topic 4", "stopped", "back", "topic 4"]);
		});

		it("sends no topic pull after its redrive pull until the connection is back", async () => {
			const statuses = new FakeStatusFeed();
			const log: string[] = [];
			const redrive = redriveOf([new StubWaitingPull()], log);
			const topic = new SpyPulls([], log);
			await consumers.open({ topic, statuses, redrive }).activate();
			await nextTurn();

			await statuses.push(DISCONNECT);
			log.push("back");
			await statuses.push(RECONNECT);
			await nextTurn();

			expect(log).toEqual(["redrive 4", "back", "topic 4"]);
		});

		it("reports no failed read for a pull that fails with it", async () => {
			const statuses = new FakeStatusFeed();
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const pulls = new SpyPulls([new StubArrivingPull(arrival.promise)]);
			const subject = consumers.open({ topic: pulls, statuses });
			const failures = new ReadFailures(subject);
			await subject.activate();
			await nextTurn();
			await statuses.push(DISCONNECT);

			arrival.reject(new TimeoutError());
			await statuses.push(RECONNECT);
			await nextTurn();

			expect(failures.causes).toEqual([]);
		});
	});

	describe("when stopped", () => {
		it("runs a delivery that was on its way", async () => {
			const received: DeliveredMessage[] = [];
			const subject = consumers.open({
				topic: new SpyPulls([
					new StubInTransitPull(new SpyJetStreamDelivery()),
				]),
				deliver: async (msg) => {
					received.push(msg);
				},
			});
			await subject.activate();
			await nextTurn();

			await subject.stop();

			expect(received).toHaveLength(1);
		});

		describe("when the connection drops before the server confirms the end of its pull", () => {
			it("stops at once", async () => {
				const statuses = new FakeStatusFeed();
				const subject = consumers.open({
					topic: new SpyPulls([new StubUnconfirmedPull()]),
					statuses,
				});
				await subject.activate();
				await nextTurn();

				const stopping = subject.stop();
				await statuses.push(DISCONNECT);
				await stopping;

				expect(subject.lifetime.state.status).toBe("stopped");
			});
		});
	});

	describe("when a park of a delivery fails", () => {
		let parking: SpyParkingPublisher;
		let park: SettlingDelivery;
		let subject: NatsConsumer;

		beforeEach(async () => {
			parking = new SpyParkingPublisher();
			park = new SettlingDelivery((msg) =>
				rejectionOf(msg.park(FRAME, unbounded)),
			);
			subject = consumers.open({
				topic: new SpyPulls([arrivedPull()]),
				parking,
				deliver: park.deliver,
			});
			await subject.activate();
			await park.started;
		});

		describe("when its parking stream is gone", () => {
			it("ends the subscription as lost", async () => {
				const lost = new ParkingLostError();

				parking.refuse(lost);
				await park.settled;

				expect(await subject.lifetime.ended).toEqual({
					status: "terminal",
					reason: "lost",
					cause: lost,
				});
			});
		});

		describe("when the server refused it for another cause", () => {
			it("keeps the subscription running", async () => {
				parking.refuse(new Error("parking refused"));
				await park.settled;

				expect(subject.lifetime.state.status).toBe("running");
			});
		});
	});

	describe("when its redrive route holds messages", () => {
		it("pulls from it first, for every free slot, then pulls the topic for the slots left", async () => {
			const log: string[] = [];
			const redrive = redriveOf([arrivedPull()], log);
			const handling = Promise.withResolvers<void>();
			const subject = consumers.open({
				topic: new SpyPulls([], log),
				redrive,
				deliver: () => handling.promise,
			});

			await subject.activate();
			await nextTurn();
			const pulled = Array.from(log);
			handling.resolve();

			expect(pulled).toEqual(["redrive 4", "topic 3"]);
		});

		it("pulls no topic while they fill every slot", async () => {
			const log: string[] = [];
			const redriven = Array.from({ length: subscription.slots }, () =>
				arrivedPull(),
			);
			const handling = Promise.withResolvers<void>();
			const subject = consumers.open({
				topic: new SpyPulls([], log),
				redrive: redriveOf([new StubJoinedPull(redriven)], log),
				deliver: () => handling.promise,
			});

			await subject.activate();
			await nextTurn();
			const whileFull = Array.from(log);
			handling.resolve();

			expect(whileFull).toEqual(["redrive 4"]);
		});

		it("pulls from it again before it pulls the topic again", async () => {
			const log: string[] = [];

			await consumers
				.open({
					topic: new SpyPulls([new StubEndedPull()], log),
					redrive: redriveOf([arrivedPull()], log),
				})
				.activate();
			await nextTurn();

			expect(log).toEqual(["redrive 4", "topic 4", "redrive 4", "topic 4"]);
		});

		it("parks a redriven delivery under the redrive stream's position", async () => {
			const parking = new SpyParkingPublisher();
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

		it("ends for want of a permission once the server denies a pull of the instance's own position", async () => {
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({ sub: broadcast, statuses });
			await subject.activate();
			const denial = new PermissionViolationError(
				"Permissions Violation for Publish",
				"publish",
				`$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print__b__${consumers.instance.id}`,
			);

			await statuses.push({ type: "error", error: denial });

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "permission",
				cause: denial,
			});
		});

		it("delivers each message as the instance's own", async () => {
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new SpyPulls([arrivedPull()]),
				sub: broadcast,
				deliver: delivery.receive,
			});

			await subject.activate();

			const message = await delivery.message;
			expect(message.instanceId).toBe(consumers.instance.id);
		});

		it("holds a delivery past the point a competing one is fenced", async () => {
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new SpyPulls([arrivedPull()]),
				sub: broadcast,
				deliver: delivery.receive,
			});
			await subject.activate();
			const msg = await delivery.message;

			clock.advance(FENCED_AFTER_MS);

			expect(await msg.extend()).toBe("held");
		});

		it("deletes its position once the handlers in flight have finished", async () => {
			const log: string[] = [];
			const handling = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const subject = consumers.open({
				topic: new SpyPulls([arrivedPull()]),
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
			await nextTurn();
			handling.resolve();
			await stopping;

			expect(log).toEqual(["handled", "deleted"]);
		});

		it("has stopped once the server deleted its position", async () => {
			let deleted = false;
			const subject = consumers.open({
				sub: broadcast,
				deletePosition: async () => {
					await nextTurn();
					deleted = true;
				},
			});
			await subject.activate();

			await subject.stop();

			expect(deleted).toBe(true);
		});

		it("stops without deleting its position while disconnected, since the server deletes an unread one itself", async () => {
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({ sub: broadcast, statuses });
			await subject.activate();
			await statuses.push(DISCONNECT);

			await subject.stop();

			expect(consumers.deletedPositions).toBe(0);
		});

		describe("when the server refuses to delete its position", () => {
			const refusal = new RequestError("connection disconnected");
			let subject: NatsConsumer;
			let failedReads: ReadFailures;
			let failedSweeps: unknown[];

			beforeEach(async () => {
				subject = consumers.open({
					sub: broadcast,
					deletePosition: async () => {
						throw refusal;
					},
				});
				failedReads = new ReadFailures(subject);
				failedSweeps = [];
				subject.lifetime.observeSweepFailures((cause) =>
					failedSweeps.push(cause),
				);
				await subject.activate();
			});

			it("stops", async () => {
				await subject.stop();

				expect(subject.lifetime.state.status).toBe("stopped");
			});

			it("reports the refusal as a failed sweep, not a failed read", async () => {
				await subject.stop();

				expect([failedSweeps, failedReads.causes]).toEqual([[refusal], []]);
			});
		});
	});

	describe("when a competing subscription stops", () => {
		it("keeps its position for the other instances", async () => {
			const subject = consumers.open();
			await subject.activate();

			await subject.stop();

			expect(consumers.deletedPositions).toBe(0);
		});
	});

	describe("when a topic pull fails with no word of why", () => {
		it("ends the subscription as lost once a lookup finds its consumer gone", async () => {
			const topic = new SpyPulls([
				new StubEndedPull(new PullStatusError(503, "")),
			]);
			topic.failLookups(consumerNotFound);
			const subject = consumers.open({ topic });

			await subject.activate();
			await nextTurn();

			expect(subject.lifetime.state).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});

		describe("when its consumer lookup fails for another cause", () => {
			it("reports a failed read and keeps the subscription running", async () => {
				const topic = new SpyPulls([
					new StubEndedPull(new PullStatusError(503, "")),
				]);
				topic.failLookups(new RequestError("the lookup timed out"));
				const subject = consumers.open({ topic });
				const failures = new ReadFailures(subject);

				await subject.activate();
				await nextTurn();

				expect([failures.causes, subject.lifetime.state.status]).toEqual([
					[expect.any(PullStatusError)],
					"running",
				]);
			});
		});
	});

	describe("when nobody confirms the settlement of its deliveries", () => {
		it("ends the subscription as lost once a lookup finds its consumer gone", async () => {
			const topic = new SpyPulls([arrivedPull(unconfirmedDelivery())]);
			topic.failLookups(consumerNotFound);
			const settlement = new SettlingDelivery((msg) => rejectionOf(msg.ack()));
			const subject = consumers.open({ topic, deliver: settlement.deliver });

			await subject.activate();

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});
		});

		it("looks its consumer up once for those that fail together, and stays running while it is there", async () => {
			const topic = new SpyPulls([arrivedPull(unconfirmedDelivery())]);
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

		it("looks nothing up while the connection is down", async () => {
			const topic = new SpyPulls([arrivedPull(unconfirmedDelivery())]);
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
			const topic = new SpyPulls([arrivedPull(unconfirmedDelivery())]);
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({ topic, deliver: delivery.receive });
			await subject.activate();
			const msg = await delivery.message;
			await subject.stop();

			await rejectionOf(msg.ack());

			expect(topic.lookups).toBe(0);
		});

		describe("when its consumer went after an earlier one failed", () => {
			it("ends the subscription as lost", async () => {
				const topic = new SpyPulls([arrivedPull(unconfirmedDelivery())]);
				const settlement = new SettlingDelivery(async (msg) => {
					await rejectionOf(msg.ack());
					topic.failLookups(consumerNotFound);
					await rejectionOf(msg.ack());
				});
				const subject = consumers.open({ topic, deliver: settlement.deliver });

				await subject.activate();

				expect(await subject.lifetime.ended).toEqual({
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				});
			});
		});

		describe("when a redriven delivery's is the consumer that is gone", () => {
			it("ends the subscription as lost", async () => {
				const redrive = redriveOf([arrivedPull(unconfirmedDelivery())]);
				redrive.failLookups(consumerNotFound);
				const settlement = new SettlingDelivery((msg) =>
					rejectionOf(msg.ack()),
				);
				const subject = consumers.open({
					redrive,
					deliver: settlement.deliver,
				});

				await subject.activate();

				expect(await subject.lifetime.ended).toEqual({
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				});
			});
		});
	});

	describe("when its redrive route is gone", () => {
		it("ends the subscription as lost", async () => {
			const subject = consumers.open({
				redrive: redriveOf([new StubEndedPull(consumerNotFound)]),
			});

			await subject.activate();

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "lost",
				cause: new TopologyLostError({
					lost: ["messages"],
					cause: consumerNotFound,
				}),
			});
		});

		it("pulls no more", async () => {
			const topic = new SpyPulls();
			const subject = consumers.open({
				topic,
				redrive: redriveOf([new StubEndedPull(consumerNotFound)]),
			});

			await subject.activate();
			await nextTurn();

			expect(topic.sent).toBe(0);
		});
	});

	describe("when it ends while it pauses", () => {
		it("leaves no timer", async () => {
			const statuses = new FakeStatusFeed();
			const subject = consumers.open({
				topic: new SpyPulls([turnedAwayPull()]),
				statuses,
			});
			await subject.activate();
			await nextTurn();

			await statuses.push({
				type: "error",
				error: new PermissionViolationError(
					"denied",
					"publish",
					"$JS.API.CONSUMER.MSG.NEXT.flume__orders.shipping__label_print",
				),
			});

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when its redrive route is empty", () => {
		it("goes on reading the topic, and pulls the redrive route again once a second has passed", async () => {
			const waiting = new StubWaitingPull();
			const topic = new SpyPulls([
				new StubEndedPull(),
				new StubEndedPull(),
				waiting,
			]);
			const redrive = redriveOf();
			await consumers.open({ topic, redrive }).activate();
			await nextTurn();
			const sentWithinSecond = redrive.sent;

			clock.advance(1_000);
			waiting.stop();
			await nextTurn();

			expect([sentWithinSecond, redrive.sent]).toEqual([1, 2]);
		});
	});

	describe("when its redrive route does not answer", () => {
		it("goes on reading the topic, and pulls the redrive route again once its delay has passed", async () => {
			const redrive = redriveOf([new StubEndedPull(new TimeoutError())]);
			const waiting = new StubWaitingPull();
			const topic = new SpyPulls([
				new StubEndedPull(),
				new StubEndedPull(),
				waiting,
			]);
			const subject = consumers.open({ topic, redrive });
			const failures = new ReadFailures(subject);
			await subject.activate();
			await nextTurn();
			const sentWithinDelay = redrive.sent;

			clock.advance(FIRST_DELAY_MS);
			waiting.stop();
			await nextTurn();

			expect({
				sentWithinDelay,
				sent: redrive.sent,
				failures: failures.causes,
			}).toEqual({
				sentWithinDelay: 1,
				sent: 2,
				failures: [expect.any(TimeoutError)],
			});
		});
	});

	describe("when its lease is raised while it holds a delivery", () => {
		it("still extends the delivery after the old lease would have fenced it", async () => {
			const terms = {
				...consumerTerms(labelPrintSubscription()),
				leaseMs: 6_000,
			};
			const delivery = new ReceivedDelivery();
			const subject = consumers.open({
				topic: new SpyPulls([arrivedPull()]),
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
		it("counts its lease from the moment the pull was sent", async () => {
			const msg = await consumers.deliveredLate({
				leaseMs: 6_000,
				waitMs: FENCED_AFTER_MS,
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

	describe("when its pull fails as it stops", () => {
		it("stops at once", async () => {
			const arrival = Promise.withResolvers<JetStreamDelivery>();
			const pulls = new SpyPulls([new StubArrivingPull(arrival.promise)]);
			const subject = consumers.open({ topic: pulls });
			await subject.activate();
			await nextTurn();

			const stopping = subject.stop();
			arrival.reject(new TimeoutError());
			await stopping;

			expect(subject.lifetime.state.status).toBe("stopped");
		});
	});

	describe("when the connection closed", () => {
		it("ends the subscription as failed", async () => {
			const subject = consumers.open({
				topic: new SpyPulls([new StubEndedPull(new ClosedConnectionError())]),
			});

			await subject.activate();

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "failed",
				cause: expect.any(ClosedConnectionError),
			});
		});
	});

	describe("when the server denies the subscription its replies", () => {
		it("ends the subscription for want of a permission", async () => {
			const denial = new PermissionViolationError(
				"Permissions Violation for Subscription",
				"subscription",
				"_INBOX.x",
			);
			const subject = consumers.open({
				topic: new SpyPulls([new StubEndedPull(denial)]),
			});

			await subject.activate();

			expect(await subject.lifetime.ended).toEqual({
				status: "terminal",
				reason: "permission",
				cause: denial,
			});
		});
	});

	describe("when the server denies another subscription's publish", () => {
		it("keeps the subscription running", async () => {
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
	});
});
