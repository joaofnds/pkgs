import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import {
	EventId,
	PublishRefusedError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	cutOff,
	disposeInTurn,
	emitEachSecond,
	FaultProxy,
	HeldHandler,
	pollUntil,
	reconnected,
	rejectionOf,
	tally,
} from "@joaofnds/flume-test-support";
import {
	createFlumeInstance,
	PUBLISH_WINDOW_MAX_COUNT,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { LoadingServerError } from "../../src/loading-server-error";
import { RedisBroker } from "../../src/redis-broker";
import { topicStreamKey } from "../../src/redis-keys";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { brokerUrl } from "../broker-url";
import { answeredPings } from "../support/answered-pings";
import { BillingInstances } from "../support/billing-instances";
import { errorReply } from "../support/error-reply";
import { GatedSubscription } from "../support/gated-subscription";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishNamed } from "../support/publish-named";
import { RecordingDeliveries } from "../support/recording-deliveries";
import { replyCodesOf } from "../support/reply-codes-of";
import { uniqueTopic } from "../support/unique-topic";

const random = new SystemRandom();
const OUTAGE_SECONDS = 60;
const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => disposeInTurn(instances, brokers));

	afterAll(() => server.disconnect());

	describe("when the server cannot serve for a while", () => {
		it.each([
			{
				situation: "a script keeps it busy",
				start: () => server.faults.busyScript(),
				reply: "BUSY",
			},
			{
				situation: "it reloads its dataset",
				start: () => server.faults.slowReload(),
				reply: "LOADING",
			},
		])(
			"keeps running while $situation, and reports each failed read with the reply",
			async ({ start, reply }) => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock: systemClock,
						random: new FakeRandom(0.5),
					}),
				});
				await subscription.holdFirst();
				await using fault = await start();

				subscription.open();
				await subscription.untilReadFails();
				const whileFailing = subscription.status;
				await fault.end();

				expect({
					whileFailing,
					replies: replyCodesOf(subscription.failures),
				}).toEqual({ whileFailing: "running", replies: [reply] });
			},
		);

		it.each([
			{
				situation: "a script kept it busy",
				start: () => server.faults.busyScript(),
			},
			{
				situation: "it reloaded its dataset",
				start: () => server.faults.slowReload(),
			},
		])(
			"delivers again on the same connections once $situation",
			async ({ start }) => {
				const instance = createFlumeInstance({
					clock: systemClock,
					random: new FakeRandom(0.5),
				});
				using subscription = await GatedSubscription.start(brokers, {
					instance,
				});
				await subscription.holdFirst();
				const before = await server.connections.of(instance.id);
				await using fault = await start();
				subscription.open();
				await subscription.untilReadFails();

				await fault.end();
				await subscription.publish(2);
				await subscription.untilReceived(2);

				expect({
					received: subscription.received,
					connections: await server.connections.of(instance.id),
				}).toEqual({
					received: [new Uint8Array([1]), new Uint8Array([2])],
					connections: before,
				});
			},
		);

		it("keeps the subscription running while it is a replica cut off from its primary, and delivers again once it is a primary", async () => {
			using subscription = await GatedSubscription.start(brokers, {
				instance: createFlumeInstance({
					clock: systemClock,
					random: new FakeRandom(0.5),
				}),
			});
			await subscription.holdFirst();
			await using fault = await server.faults.replicaOfMissingPrimary();
			subscription.open();
			await subscription.untilReadFails();
			const whileFailing = subscription.status;

			await fault.end();
			await subscription.until(
				"the broker is connected to a primary",
				() => subscription.broker.connected,
			);
			await subscription.publish(2);
			await subscription.untilReceived(2);

			expect({
				whileFailing,
				received: subscription.received,
				after: subscription.status,
			}).toEqual({
				whileFailing: "running",
				received: [new Uint8Array([1]), new Uint8Array([2])],
				after: "running",
			});
		});

		it.each([
			{
				situation: "a script keeps it busy",
				start: () => server.faults.busyScript(),
				reply: "BUSY",
			},
			{
				situation: "it reloads its dataset",
				start: () => server.faults.slowReload(),
				reply: "LOADING",
			},
			{
				situation: "it is a replica cut off from its primary",
				start: () => server.faults.replicaOfMissingPrimary(),
				reply: "READONLY",
			},
		])(
			"refuses an emit as unavailable while $situation, keeping the server's reply and storing nothing",
			async ({ start, reply }) => {
				const { topic, broker } = await brokers.declare();
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				await using fault = await start();

				const refusal = await rejectionOf(publishNamed(broker, topic, eventId));

				await fault.end();

				expect({
					refusal,
					stored: await server.client.xLen(topicStreamKey(topic)),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "unavailable",
						eventId: eventId.value,
						cause: errorReply(reply),
					}),
					stored: 0,
				});
			},
		);

		it("connects once the server it dials has loaded its dataset", async () => {
			await using fault = await server.faults.slowReload();
			const broker = brokers.build();
			const connecting = broker.connect(new AbortController().signal);
			await pollUntil(
				"a dial fails",
				() => broker.dialFailure !== undefined,
				5_000,
				systemClock,
			);
			const whileLoading = broker.dialFailure;

			await fault.end();
			await connecting;

			expect([whileLoading, broker.connected]).toEqual([
				expect.any(LoadingServerError),
				true,
			]);
		});

		describe("when its connections drop and reconnect into it", () => {
			it.each([
				{
					situation: "a script keeps it busy",
					start: () => server.faults.busyScript(),
				},
				{
					situation: "it reloads its dataset",
					start: () => server.faults.slowReload(),
				},
				{
					situation: "it is a replica cut off from its primary",
					start: () => server.faults.replicaOfMissingPrimary(),
				},
			])(
				"keeps the subscription running while $situation and delivers again on connections of the same names once it can",
				async ({ start }) => {
					using proxy = await FaultProxy.start(brokerUrl());
					const instance = createFlumeInstance({ clock: systemClock, random });
					const probe = new RecordingBrokerProbe();
					const { topic, broker, sub } = await brokers.declare({
						instance,
						url: proxy.url,
						probe,
					});
					const deliveries = new RecordingDeliveries();
					const consumer = await brokers.consume(
						broker,
						sub,
						deliveries.deliver,
					);
					const before = await server.connections.namesOf(instance.id);
					await using fault = await start();
					proxy.sever();
					await pollUntil(
						"the broker reports a disconnect",
						() => probe.connectionEvents.includes("disconnected"),
						5_000,
						systemClock,
					);

					await fault.end();
					await pollUntil(
						"the broker reconnects",
						() => broker.connected,
						15_000,
						systemClock,
					);
					await broker.publish(
						topic,
						new Uint8Array([2]),
						new EventId({ producer: "billing", value: "e-2" }),
					);
					await deliveries.untilCount(1);

					expect({
						received: deliveries.messages.map(({ body }) => body),
						status: consumer.lifetime.state.status,
						connections: await server.connections.namesOf(instance.id),
					}).toEqual({
						received: [new Uint8Array([2])],
						status: "running",
						connections: before,
					});
				},
				30_000,
			);
		});

		describe("when a read fails while the connection stays up", () => {
			let clock: FakeClock;

			beforeEach(() => {
				clock = new FakeClock();
			});

			it("stops while it pauses", async () => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using _ = await subscription.readFromBusyServer(server.faults);

				await subscription.consumer.stop();

				expect(subscription.status).toBe("stopped");
			});

			it("leaves no timer behind when it stops while it pauses", async () => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using _ = await subscription.readFromBusyServer(server.faults);

				await brokers.close();

				expect(clock.pendingTimers).toBe(0);
			});

			it("reads again once its pause has passed", async () => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using _ = await subscription.readFromBusyServer(server.faults);
				await answeredPings(server.client, 20);
				const failedWhilePausing = subscription.failures.length;

				clock.advance(125);
				await subscription.untilReadsFailed(2);

				expect(failedWhilePausing).toBe(1);
			});

			it("pauses twice as long after the second failed read in a row", async () => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using _ = await subscription.readFromBusyServer(server.faults);
				clock.advance(125);
				await subscription.untilReadsFailed(2);
				await answeredPings(server.client, 20);

				clock.advance(249);
				await answeredPings(server.client, 20);
				const failedWhilePausing = subscription.failures.length;
				clock.advance(1);
				await subscription.untilReadsFailed(3);

				expect(failedWhilePausing).toBe(2);
			});

			it("pauses for the first delay again after a successful read ends a run of failures", async () => {
				using subscription = await GatedSubscription.start(brokers, {
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using busy = await subscription.readFromBusyServer(server.faults);
				clock.advance(125);
				await subscription.untilReadsFailed(2);
				await busy.end();
				await subscription.publish(2);
				clock.advance(250);
				await subscription.untilReceived(2);
				await using busyAgain = await server.faults.busyScript();
				subscription.release();
				await subscription.untilReadFails();
				await busyAgain.end();
				await subscription.publish(3);

				clock.advance(124);
				await answeredPings(server.client, 20);
				const receivedWhilePausing = subscription.received.length;
				clock.advance(1);
				await subscription.untilReceived(3);

				expect(receivedWhilePausing).toBe(2);
			});

			it("reads again as soon as its reading connection is back instead of waiting out its pause", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				using subscription = await GatedSubscription.start(brokers, {
					url: proxy.url,
					instance: createFlumeInstance({
						clock,
						random: new FakeRandom(0.5),
					}),
				});
				await using busy = await subscription.readFromBusyServer(server.faults);
				await busy.end();
				await cutOff(proxy, () => subscription.broker.connected, systemClock);

				proxy.acceptNew();

				await subscription.until(
					"the broker reconnects",
					() => subscription.broker.connected,
				);
				await subscription.publish(2);
				await subscription.untilReceived(2);

				expect(subscription.status).toBe("running");
			});
		});
	});

	describe("when the server ends a waiting read with an error", () => {
		it("delivers again on the same subscription", async () => {
			const instance = createFlumeInstance({ clock: systemClock, random });
			const { topic, broker, sub } = await brokers.declare({ instance });
			const deliveries = new RecordingDeliveries();
			const consumer = await brokers.consume(broker, sub, deliveries.deliver);
			const reader = await server.connections.readingIdOf(instance);
			await pollUntil(
				"the waiting read is unblocked",
				async () => {
					const unblocked = await server.client.clientUnblock(reader, "ERROR");
					return unblocked === 1;
				},
				5_000,
				systemClock,
			);

			await broker.publish(
				topic,
				new Uint8Array([2]),
				new EventId({ producer: "billing", value: "e-2" }),
			);
			await deliveries.untilCount(1);

			expect([
				deliveries.messages[0].body,
				consumer.lifetime.state.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		});
	});

	describe("when the server is unreachable for a minute under publish load", () => {
		it("refuses every emit as disconnected and stores none", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using flumes = new BillingInstances();
			using handler = new HeldHandler();
			const clock = new FakeClock();
			const topic = uniqueTopic();
			const flume = flumes.open({ url: proxy.url }, { clock });
			flume.topic(topic.name);
			flume.on({ topic: topic.name, subscription: "charge" }, handler);
			await flume.start();
			const slots = 4;
			await Promise.all(
				Array.from({ length: slots }, (_, order) =>
					flume.emit(topic.name, { order }),
				),
			);
			await pollUntil(
				"every slot is held",
				() => handler.running === slots,
				5_000,
				systemClock,
			);

			await cutOff(proxy, () => flume.status().connected, systemClock);
			const outcomes = await emitEachSecond({
				flume,
				topic,
				clock,
				seconds: OUTAGE_SECONDS,
			});
			await reconnected(proxy, () => flume.status().connected, systemClock);
			const stored = await server.client.xLen(topicStreamKey(topic));

			expect({
				outcomes: tally(outcomes),
				storedDuringOutage: stored - slots,
			}).toEqual({
				outcomes: { disconnected: OUTAGE_SECONDS * PUBLISH_WINDOW_MAX_COUNT },
				storedDuringOutage: 0,
			});
		});
	});
});
