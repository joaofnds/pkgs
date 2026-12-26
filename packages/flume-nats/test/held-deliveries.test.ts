import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { Retention, SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	disposeInTurn,
	FaultProxy,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	Broker,
	DeliveredMessage,
	Subscription,
	TopicDeclaration,
} from "@joaofnds/flume/adapter";
import { Declarer } from "@joaofnds/flume/adapter/testing";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

import { NatsBroker } from "../src/nats-broker";
import { consumerName, topicStreamName } from "../src/nats-names";
import { labelPrintSubscription } from "../src/test-support/label-print-subscription";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { cutWhilePulling } from "./support/cut-while-pulling";
import { HeldDeliveries } from "./support/held-deliveries";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedBrokers } from "./support/opened-brokers";
import { PositionInspector } from "./support/position-inspector";
import { publishedEach } from "./support/published-each";
import { RunningConsumers } from "./support/running-consumers";
import { uniqueTopic } from "./support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;
const SLOTS = 4;
const unbounded = new AbortController().signal;

describe(NatsBroker, () => {
	describe("holding deliveries", () => {
		const brokers = new OpenedBrokers({ clock: systemClock, random });
		const consumers = new RunningConsumers();
		let inspector: JetStreamInspector;
		let publisher: Broker;
		let sub: Subscription;
		let declared: {
			readonly topics: readonly TopicDeclaration[];
			readonly subscriptions: readonly Subscription[];
		};
		let deliveries: HeldDeliveries;
		let position: PositionInspector;
		let probe: RecordingBrokerProbe;

		beforeAll(async () => {
			inspector = await JetStreamInspector.connect();
		});

		afterAll(() => inspector.close());

		beforeEach(async () => {
			const topic = uniqueTopic();

			probe = new RecordingBrokerProbe();
			deliveries = new HeldDeliveries();
			sub = labelPrintSubscription({ topic, slots: SLOTS });
			position = new PositionInspector(inspector.manager, {
				stream: topicStreamName(topic),
				consumer: consumerName(sub),
			});
			declared = {
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.window({ maxAgeMs: HOUR_MS }),
					}),
				],
				subscriptions: [sub],
			};
			publisher = await brokers.connect();
			await new Declarer(publisher.topology).declare(declared);
		});

		afterEach(async () => {
			deliveries.release();
			await disposeInTurn(consumers, brokers);
		});

		it("still extends a delivery it held as its connection dropped once it is back", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ servers: [proxy.url], probe });
			await consumers.consume(broker, sub, deliveries.hold);
			await publishedEach(publisher, sub.topic, [1]);
			await deliveries.held(1);

			await cutWhilePulling({ proxy, position, probe });

			expect(await deliveries.messages[0].extend()).toBe("held");
		});

		it("extends a delivery that reached it after its connection came back", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ servers: [proxy.url], probe });
			await consumers.consume(broker, sub, deliveries.hold);

			await cutWhilePulling({ proxy, position, probe });
			await publishedEach(publisher, sub.topic, [1]);
			await deliveries.held(1);

			expect(await deliveries.messages[0].extend()).toBe("held");
		});

		it("parks a message of a topic stream created again while every slot was busy, beside the one parked from its sequence before", async () => {
			const before = new Uint8Array([1]);
			const after = new Uint8Array([5]);
			const broker = await brokers.connect();
			await consumers.consume(broker, sub, deliveries.hold);
			await publishedEach(publisher, sub.topic, [1, 2, 3, 4]);
			await deliveries.held(SLOTS);
			await deliveries.messages[0].park(before, unbounded);
			await inspector.manager.streams.delete(topicStreamName(sub.topic));
			await new Declarer(publisher.topology).declare(declared, {
				recreate: declared,
			});
			await publishedEach(publisher, sub.topic, [5]);
			deliveries.release();
			await deliveries.held(SLOTS + 1);
			const created = deliveries.messages[SLOTS];

			await created.park(after, unbounded);

			const parked = await publisher.parking.list(
				sub,
				{ limit: 10 },
				unbounded,
			);

			expect({
				sequences: [deliveries.messages[0].id, created.id],
				parked,
			}).toEqual({
				sequences: ["1", "1"],
				parked: [
					expect.objectContaining({ kind: "frame", frame: before }),
					expect.objectContaining({ kind: "frame", frame: after }),
				],
			});
		});

		it.each([
			{
				action: "an acknowledgement",
				settle: (msg: DeliveredMessage): Promise<unknown> => msg.ack(),
			},
			{
				action: "an extension",
				settle: (msg: DeliveredMessage): Promise<unknown> => msg.extend(),
			},
			{
				action: "a hand-back",
				settle: (msg: DeliveredMessage): Promise<unknown> => msg.nack(0),
			},
		])(
			"ends the subscription for want of a permission, with the denial, once the server denies $action",
			async ({ settle }) => {
				const broker = await brokers.connect({
					authenticator: asUser("noack"),
				});
				const consumer = await consumers.consume(broker, sub, deliveries.hold);
				await publishedEach(publisher, sub.topic, [1]);
				await deliveries.held(1);

				const failure = await rejectionOf(settle(deliveries.messages[0]));

				expect({ failure, ending: consumer.lifetime.state }).toEqual({
					failure: expect.any(RequestError),
					ending: {
						status: "terminal",
						reason: "permission",
						cause: expect.any(PermissionViolationError),
					},
				});
			},
		);

		describe("when the connection comes back with some of them taken", () => {
			it("takes no delivery past its slots", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ servers: [proxy.url], probe });
				await consumers.consume(broker, sub, deliveries.hold);
				await publishedEach(publisher, sub.topic, [1, 2]);
				await deliveries.held(2);

				await cutWhilePulling({ proxy, position, probe });
				await publishedEach(publisher, sub.topic, [3, 4, 5, 6, 7, 8]);
				await deliveries.held(SLOTS);

				const { num_ack_pending, num_pending } = await position.info();

				expect({
					held: deliveries.messages.length,
					num_ack_pending,
					num_pending,
				}).toEqual({ held: SLOTS, num_ack_pending: SLOTS, num_pending: 4 });
			});
		});
	});
});
