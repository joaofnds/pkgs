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
	Broker,
	DeliveredMessage,
	Subscription,
	SystemClock,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	Declarer,
	FakeProbe,
	MIN_LEASE_MS,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamManager } from "@nats-io/jetstream";
import { PermissionViolationError } from "@nats-io/transport-node";
import { NatsBroker } from "../src/nats-broker";
import { labelPrintSubscription } from "../src/test-support/label-print-subscription";
import { ReceivedDelivery } from "../src/test-support/received-delivery";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { handBackRedriven } from "./support/hand-back-redriven";
import { HeldDelivery } from "./support/held-delivery";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintParkId } from "./support/label-print-park-id";
import { labelPrintStreams } from "./support/label-print-streams";
import { OpenedBrokers } from "./support/opened-brokers";
import { OpenedFlumes } from "./support/opened-flumes";
import { PositionInspector } from "./support/position-inspector";
import { publishedEach } from "./support/published-each";
import { RefusedBesideHealthy } from "./support/refused-beside-healthy";
import { RunningConsumers } from "./support/running-consumers";
import { SubscriptionStreams } from "./support/subscription-streams";
import { uniqueTestTopic } from "./support/unique-test-topic";

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();
const HOUR_MS = 60 * 60 * 1000;
const FRAME = new Uint8Array([0xff, 0xfe, 7]);

describe(NatsBroker, () => {
	const brokers = new OpenedBrokers();
	const consumers = new RunningConsumers();
	const flumes = new OpenedFlumes();
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(async () => {
		await flumes.stop();
		await consumers.stop();
		await brokers.close();
	});

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const broker = await brokers.connect();
			await using held = await HeldDelivery.through(broker);
			const { topicPosition } = labelPrintStreams(inspector, held.token);
			const pendingBefore = await topicPosition.ackPending();

			await held.message.ack();

			expect([pendingBefore, await topicPosition.ackPending()]).toEqual([1, 0]);
		});

		it("acknowledges all 20 deliveries settled within one round trip, refusing none", async () => {
			const { topic, token } = uniqueTestTopic();
			const { topicPosition } = labelPrintStreams(inspector, token);
			const broker = await brokers.connect();
			const subscription = labelPrintSubscription({ topic, slots: 20 });
			await new Declarer(broker.topology).declare({
				topics: declaration(topic).topics,
				subscriptions: [subscription],
			});
			const delivered: DeliveredMessage[] = [];
			await consumers.consume(broker, subscription, async (msg) => {
				delivered.push(msg);
			});
			await publishedEach(
				broker,
				topic,
				Array.from({ length: 20 }, (_, i) => i),
			);
			await pollUntil(
				"all 20 messages are delivered",
				() => delivered.length === 20,
				10_000,
				systemClock,
			);

			const settled = await Promise.allSettled(
				delivered.map((msg) => msg.ack()),
			);

			expect([
				settled.filter(({ status }) => status === "fulfilled").length,
				await topicPosition.ackPending(),
			]).toEqual([20, 0]);
		});

		describe("when its redrive route holds a message", () => {
			let topic: Topic;
			let token: string;
			let broker: Broker;
			let sub: Subscription;
			let labelPrint: SubscriptionStreams;

			beforeEach(async () => {
				({ topic, token } = uniqueTestTopic());
				broker = await brokers.connect();

				const declared = declaration(topic);

				[sub] = declared.subscriptions;
				await new Declarer(broker.topology).declare(declared);
				labelPrint = labelPrintStreams(inspector, token);
				await labelPrint.redrive(new Uint8Array([9]));
			});

			it("delivers it as a first attempt and acknowledges it on the redrive stream", async () => {
				const delivery = new ReceivedDelivery();
				await consumers.consume(broker, sub, delivery.receive);
				const msg = await delivery.message;
				const pendingBefore = await labelPrint.redrivePosition.ackPending();

				await msg.ack();

				expect({
					deliveryCount: msg.deliveryCount,
					body: msg.body,
					pending: [
						pendingBefore,
						await labelPrint.redrivePosition.ackPending(),
					],
				}).toEqual({
					deliveryCount: 1,
					body: new Uint8Array([9]),
					pending: [1, 0],
				});
			});

			it("delivers it before a message the topic stream holds", async () => {
				await publishedEach(broker, topic, [1]);
				const delivered: Uint8Array[] = [];

				await consumers.consume(broker, sub, async (msg) => {
					delivered.push(msg.body);
					await msg.ack();
				});
				await pollUntil(
					"both messages are delivered",
					() => delivered.length === 2,
					10_000,
					systemClock,
				);

				expect(delivered).toEqual([new Uint8Array([9]), new Uint8Array([1])]);
			});

			it("delivers the topic's messages without waiting while the redriven message waits out its retry delay", async () => {
				const delivered: Uint8Array[] = [];
				await consumers.consume(
					broker,
					labelPrintSubscription({ topic, slots: 1 }),
					async (msg) => {
						delivered.push(msg.body);
						await handBackRedriven(msg, HOUR_MS);
					},
				);
				await pollUntil(
					"the redriven message is delivered",
					() => delivered.length === 1,
					10_000,
					systemClock,
				);

				await publishedEach(broker, topic, [1, 2]);

				await pollUntil(
					"both topic messages are delivered",
					() => delivered.length === 3,
					3_000,
					systemClock,
				);
			});

			it("parks it under the redrive stream's position and acknowledges it there", async () => {
				const delivery = new ReceivedDelivery();
				await consumers.consume(broker, sub, delivery.receive);
				const msg = await delivery.message;
				const parkId = await labelPrintParkId(
					inspector.manager,
					`flume__${token}__redrive`,
					msg,
				);

				const hold = await msg.park(sub.parkingAddress(), FRAME, unbounded);

				expect({
					hold,
					parked: await labelPrint.deadLetters(),
					pending: await labelPrint.redrivePosition.ackPending(),
				}).toEqual({
					hold: "held",
					parked: [
						{
							subject: `flume.p.${token}.shipping.label_print`,
							id: parkId,
							data: FRAME,
						},
					],
					pending: 0,
				});
			});
		});

		describe("when it parks a delivery", () => {
			let held: HeldDelivery;
			let labelPrint: SubscriptionStreams;
			let parkingSubject: string;
			let parkId: string;

			beforeEach(async () => {
				held = await HeldDelivery.through(await brokers.connect());
				labelPrint = labelPrintStreams(inspector, held.token);
				parkingSubject = `flume.p.${held.token}.shipping.label_print`;
				parkId = await labelPrintParkId(
					inspector.manager,
					`flume__${held.token}`,
					held.message,
				);
			});

			afterEach(() => held[Symbol.asyncDispose]());

			it("stores its dead letter under its park id on the subscription's parking subject, then acknowledges it", async () => {
				const hold = await held.message.park(
					held.destination,
					FRAME,
					unbounded,
				);

				expect({
					hold,
					parked: await labelPrint.deadLetters(),
					pending: await labelPrint.topicPosition.ackPending(),
				}).toEqual({
					hold: "held",
					parked: [{ subject: parkingSubject, id: parkId, data: FRAME }],
					pending: 0,
				});
			});

			describe("when a park of it was stored before", () => {
				it("stores no second dead letter and acknowledges it", async () => {
					const earlier = new Uint8Array([9]);
					await inspector.client.publish(parkingSubject, earlier, {
						msgID: parkId,
					});

					const hold = await held.message.park(
						held.destination,
						FRAME,
						unbounded,
					);

					expect({
						hold,
						parked: await labelPrint.deadLetters(),
						pending: await labelPrint.topicPosition.ackPending(),
					}).toEqual({
						hold: "held",
						parked: [{ subject: parkingSubject, id: parkId, data: earlier }],
						pending: 0,
					});
				});
			});

			describe("when another stream took its parking subject", () => {
				it("stores nothing there and leaves it pending", async () => {
					const { token } = held;
					await inspector.manager.streams.delete(`flume__${token}__park`);
					await inspector.manager.streams.add({
						name: `other_${token}`,
						subjects: [`flume.p.${token}.>`],
					});

					const failure = await rejectionOf(
						held.message.park(held.destination, FRAME, unbounded),
					);

					const { state } = await inspector.manager.streams.info(
						`other_${token}`,
					);

					expect({
						failure,
						stored: state.messages,
						pending: await labelPrint.topicPosition.ackPending(),
					}).toEqual({ failure: expect.any(Error), stored: 0, pending: 1 });
				});
			});

			describe("when its parking stream was deleted", () => {
				it("leaves it pending and ends the subscription as lost", async () => {
					await inspector.manager.streams.delete(`flume__${held.token}__park`);

					const failure = await rejectionOf(
						held.message.park(held.destination, FRAME, unbounded),
					);

					expect([
						failure,
						await labelPrint.topicPosition.ackPending(),
						await held.consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});
		});

		describe("when it parks a delivery and its user may not publish to the parking subject", () => {
			it("fails the park with the server's permission error, stores nothing and leaves it pending", async () => {
				const broker = await brokers.connect({
					authenticator: asUser("nopark"),
				});
				await using held = await HeldDelivery.through(broker);
				const labelPrint = labelPrintStreams(inspector, held.token);

				const failure = await rejectionOf(
					held.message.park(held.destination, FRAME, unbounded),
				);

				expect({
					failure,
					parked: await labelPrint.deadLetters(),
					pending: await labelPrint.topicPosition.ackPending(),
				}).toEqual({
					failure: expect.objectContaining({
						cause: expect.objectContaining({
							message: expect.stringContaining("Permissions Violation"),
						}),
					}),
					parked: [],
					pending: 1,
				});
			});
		});

		describe("when the server holds its reply to the consumer lookup", () => {
			it("ends the preparation with the signal's reason once it aborts", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, token } = uniqueTestTopic();
				const broker = await brokers.connect({ servers: [proxy.url] });
				const declared = declaration(topic);
				const [sub] = declared.subscriptions;
				await new Declarer(broker.topology).declare(declared);
				const held = proxy.stallOn(token);
				const preparation = new AbortController();
				const reason = new Error("start deadline");
				const preparing = rejectionOf(
					broker.prepare(
						sub,
						{ leaseMs: sub.leaseMs, removesAcknowledged: false },
						async () => {},
						preparation.signal,
					),
				);
				await held;

				preparation.abort(reason);

				expect(await preparing).toBe(reason);
			});
		});

		describe("when its topic consumer is deleted before its first pull", () => {
			it("ends the subscription as lost", async () => {
				const broker = await brokers.connect();
				const { topic, token } = uniqueTestTopic();
				const declared = declaration(topic);
				const [sub] = declared.subscriptions;
				await new Declarer(broker.topology).declare(declared);
				const prepared = consumers.adopt(
					await broker.prepare(
						sub,
						{ leaseMs: sub.leaseMs, removesAcknowledged: false },
						async () => {},
						new AbortController().signal,
					),
				);
				await inspector.manager.consumers.delete(
					`flume__${token}`,
					"shipping__label_print",
				);

				await prepared.activate();

				expect(await prepared.lifetime.terminal).toEqual(
					expect.objectContaining({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					}),
				);
			});
		});

		describe("when the server refuses one subscription for good", () => {
			it.each([
				{
					removed: "consumer",
					remove: ({ consumers }: JetStreamManager, stream: string) =>
						consumers.delete(stream, "refused__label_print"),
				},
				{
					removed: "redrive consumer",
					remove: ({ consumers }: JetStreamManager, stream: string) =>
						consumers.delete(`${stream}__redrive`, "refused__label_print"),
				},
				{
					removed: "redrive stream",
					remove: ({ streams }: JetStreamManager, stream: string) =>
						streams.delete(`${stream}__redrive`),
				},
				{
					removed: "topic stream",
					remove: ({ streams }: JetStreamManager, stream: string) =>
						streams.delete(stream),
				},
			])(
				"ends only the subscription whose $removed was deleted, as lost",
				async ({ remove }) => {
					const broker = await brokers.connect();
					await using subscriptions =
						await RefusedBesideHealthy.through(broker);

					await remove(inspector.manager, subscriptions.refusedStream);

					expect({
						refused: await subscriptions.refused.lifetime.terminal,
						healthy: await subscriptions.healthyReceives(),
					}).toEqual({
						refused: expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
						healthy: { body: new Uint8Array([2]), status: "running" },
					});
				},
			);

			it("ends only the subscription the server denies pulls to", async () => {
				const broker = await brokers.connect({
					authenticator: asUser("nopull"),
				});
				await using subscriptions = await RefusedBesideHealthy.through(broker);

				const outcome = await subscriptions.refused.lifetime.terminal;

				expect({
					refused: outcome,
					healthy: await subscriptions.healthyReceives(),
				}).toEqual({
					refused: expect.objectContaining({
						status: "terminal",
						cause: expect.any(PermissionViolationError),
					}),
					healthy: { body: new Uint8Array([2]), status: "running" },
				});
			});
		});
	});

	describe("when its connection drops while an acknowledgement waits for its reply", () => {
		it("acknowledges the delivery once the connection is back, so it is handled once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, token } = uniqueTestTopic();
			const probe = new FakeProbe();
			const handler = new RecordingHandler();
			const flume = flumes.open({ broker: { servers: [proxy.url] }, probe });
			flume.topic(topic.name);
			flume.on({ topic: topic.name, subscription: "charge" }, handler, {
				leaseMs: MIN_LEASE_MS,
			});
			await flume.start();
			const acknowledging = proxy.stallOn("+ACK");

			await flume.emit(topic.name, { order: 1 });
			await acknowledging;
			proxy.sever();
			proxy.resume();
			await pollUntil(
				"the delivery is acknowledged",
				() => probe.handledCalls.length === 1,
				5_000,
				systemClock,
			);

			const charge = new PositionInspector(inspector.manager, {
				stream: `flume__${token}`,
				consumer: "billing__charge",
			});

			expect({
				ackFailed: probe.ackFailedCalls,
				runs: handler.events.map((event) => event.deliveryCount),
				pending: await charge.ackPending(),
			}).toEqual({ ackFailed: [], runs: [1], pending: 0 });
		});
	});

	describe("when a hand-back lands after another instance claimed the delivery", () => {
		it("delivers the message again at once, so the stale hand-back costs a duplicate run and never a loss", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare({
				topics: declaration(topic).topics,
				subscriptions: [
					labelPrintSubscription({ topic, leaseMs: MIN_LEASE_MS }),
				],
			});
			await publishedEach(broker, topic, [1]);
			const consumer = await inspector.client.consumers.get(
				`flume__${token}`,
				"shipping__label_print",
			);
			const first = await consumer.next({ expires: MIN_LEASE_MS });
			const second = await consumer.next({ expires: 2 * MIN_LEASE_MS });

			first?.nak();
			const third = await consumer.next({ expires: 1_000 });

			expect(
				[first, second, third].map((msg) => [
					msg?.seq,
					msg?.info.deliveryCount,
				]),
			).toEqual([
				[1, 1],
				[1, 2],
				[1, 3],
			]);
		});
	});
});
