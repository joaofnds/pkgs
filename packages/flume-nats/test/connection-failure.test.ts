import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Flume, SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	Declarer,
	FakeProbe,
	PUBLISH_WINDOW_MAX_COUNT,
} from "@joaofnds/flume/testing";
import {
	dropNatsPublishes,
	FaultProxy,
	HeldHandler,
	pollUntil,
	tally,
} from "@joaofnds/flume-test-support";
import { RequestError, TimeoutError } from "@nats-io/transport-node";
import { NatsBroker } from "../src/nats-broker";
import {
	consumerName,
	redriveStreamName,
	topicStreamName,
} from "../src/nats-names";
import { ReadFailures } from "../src/test-support/read-failures";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { brokerUrl } from "./broker-url";
import { declaration } from "./support/declaration";
import { emittedEachSecond } from "./support/emitted-each-second";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedBrokers } from "./support/opened-brokers";
import { OpenedFlumes } from "./support/opened-flumes";
import { outBytesAcrossOutage } from "./support/out-bytes-across-outage";
import { PositionInspector } from "./support/position-inspector";
import { ProxiedSubscription } from "./support/proxied-subscription";
import { publishedEach } from "./support/published-each";
import { RecordedDials } from "./support/recorded-dials";
import { RunningConsumers } from "./support/running-consumers";
import { uniqueTestTopic } from "./support/unique-test-topic";

const random = new SystemRandom();
const OUTAGE_SECONDS = 60;

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

describe(NatsBroker, () => {
	describe.concurrent("when its connection fails", () => {
		let inspector: JetStreamInspector;

		beforeAll(async () => {
			inspector = await JetStreamInspector.connect();
		});

		afterAll(() => inspector.close());

		describe("when the server is unreachable for a minute under publish load", () => {
			it("refuses every emit as disconnected, stores none and sends at most one extension per held slot", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using flumes = new OpenedFlumes();
				const { topic } = uniqueTestTopic();
				const dials = new RecordedDials();
				const handler = new HeldHandler();
				const flume = flumes.adopt(
					new Flume({
						namespace: "billing",
						broker: (instance) =>
							new NatsBroker(
								instance,
								{
									servers: [proxy.url],
									replicas: 1,
									probe: new RecordingBrokerProbe(),
								},
								dials.dial,
							),
						probe: new FakeProbe(),
					}),
				);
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
				const outage = outBytesAcrossOutage(dials.connections[0]);

				proxy.refuseNew();
				proxy.sever();
				const bytesAtDisconnect = await outage.disconnected;
				const outcomes = await emittedEachSecond(flume, topic, OUTAGE_SECONDS);
				proxy.acceptNew();
				const bytesAtReconnect = await outage.reconnected;
				const { state } = await inspector.manager.streams.info(
					topicStreamName(topic),
				);
				handler.release();
				await flume.stop();

				expect({
					outcomes: tally(outcomes),
					storedDuringOutage: state.messages - slots,
				}).toEqual({
					outcomes: { disconnected: OUTAGE_SECONDS * PUBLISH_WINDOW_MAX_COUNT },
					storedDuringOutage: 0,
				});
				expect(bytesAtReconnect - bytesAtDisconnect).toBeLessThanOrEqual(
					slots * "+WPI".length,
				);
			}, 120_000);
		});

		describe("when the server never answers one subscription's pulls", () => {
			it.each([
				{ route: "topic", streamName: topicStreamName },
				{ route: "redrive", streamName: redriveStreamName },
			])(
				"reports each failed pull of its $route stream and delivers again once the server answers",
				async ({ streamName }) => {
					using proxy = await FaultProxy.start(brokerUrl());
					await using brokers = new OpenedBrokers({
						clock: systemClock,
						random,
					});
					await using consumers = new RunningConsumers();
					const { topic } = uniqueTestTopic();
					const declared = declaration(topic);
					const [subscription] = declared.subscriptions;
					let dropping = true;
					proxy.filterConnections(() =>
						dropNatsPublishes(
							`$JS.API.CONSUMER.MSG.NEXT.${streamName(topic)}.${consumerName(subscription)}`,
							() => dropping,
						),
					);
					const broker = await brokers.connect({
						servers: [proxy.url],
						probe: new RecordingBrokerProbe(),
					});
					await new Declarer(broker.topology).declare(declared);
					const received: Uint8Array[] = [];
					const consumer = await consumers.consume(
						broker,
						subscription,
						async (msg) => {
							received.push(msg.body);
						},
					);
					const failures = new ReadFailures(consumer);
					await failures.first(20_000);
					const whileUnanswered = consumer.lifetime.state.status;

					dropping = false;
					await publishedEach(broker, topic, [1]);
					await pollUntil(
						"the delivery arrives",
						() => received.length === 1,
						20_000,
						systemClock,
					);

					expect([
						failures.causes[0],
						whileUnanswered,
						received,
						consumer.lifetime.state.status,
					]).toEqual([
						expect.any(TimeoutError),
						"running",
						[new Uint8Array([1])],
						"running",
					]);
				},
				45_000,
			);

			it("keeps delivering and settling the other subscription's messages", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using brokers = new OpenedBrokers({ clock: systemClock, random });
				await using consumers = new RunningConsumers();
				const held = uniqueTestTopic();
				const healthy = uniqueTestTopic();
				const heldDeclaration = declaration(held.topic);
				const healthyDeclaration = declaration(healthy.topic);
				const [heldSubscription] = heldDeclaration.subscriptions;
				const [healthySubscription] = healthyDeclaration.subscriptions;
				proxy.filterConnections(() =>
					dropNatsPublishes(
						`$JS.API.CONSUMER.MSG.NEXT.${topicStreamName(held.topic)}.${consumerName(heldSubscription)}`,
					),
				);
				const position = new PositionInspector(inspector.manager, {
					stream: topicStreamName(healthy.topic),
					consumer: consumerName(healthySubscription),
				});
				const broker = await brokers.connect({
					servers: [proxy.url],
					probe: new RecordingBrokerProbe(),
				});
				await new Declarer(broker.topology).declare(heldDeclaration);
				await new Declarer(broker.topology).declare(healthyDeclaration);
				const heldConsumer = await consumers.consume(
					broker,
					heldSubscription,
					async () => {},
				);
				const heldFailures = new ReadFailures(heldConsumer);
				const settled: Uint8Array[] = [];
				const healthyConsumer = await consumers.consume(
					broker,
					healthySubscription,
					async (msg) => {
						await msg.ack();
						settled.push(msg.body);
					},
				);
				await heldFailures.first(20_000);

				await publishedEach(broker, healthy.topic, [1, 2, 3]);
				await pollUntil(
					"three deliveries settle on the server",
					async () =>
						settled.length === 3 && (await position.ackPending()) === 0,
					5_000,
					systemClock,
				);

				expect([
					settled,
					healthyConsumer.lifetime.state.status,
					heldConsumer.lifetime.state.status,
				]).toEqual([
					[new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
					"running",
					"running",
				]);
			}, 30_000);
		});

		describe("when it consumes through the failing connection", () => {
			it("keeps the subscription running while the server is unreachable and delivers again once it returns", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using subscription = await ProxiedSubscription.through(proxy);
				proxy.refuseNew();
				proxy.sever();
				await subscription.untilDisconnected(5_000);
				const whileUnreachable = subscription.consumer.lifetime.state.status;

				proxy.acceptNew();

				expect([
					whileUnreachable,
					await subscription.publishAndReceive(),
					subscription.consumer.lifetime.state.status,
				]).toEqual(["running", new Uint8Array([2]), "running"]);
			});

			it("stops a subscription while the server is unreachable", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using subscription = await ProxiedSubscription.through(proxy);
				proxy.refuseNew();
				proxy.sever();
				await subscription.untilDisconnected(5_000);

				await subscription.consumer.stop();

				expect(subscription.consumer.lifetime.state.status).toBe("stopped");
			});

			it("delivers again after the connection drops once", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using subscription = await ProxiedSubscription.through(proxy);

				proxy.sever();
				await subscription.untilDisconnected(5_000);

				expect([
					await subscription.publishAndReceive(),
					subscription.consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			});

			it("delivers again after the connection stops answering", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using subscription = await ProxiedSubscription.through(proxy);

				proxy.silence();
				await subscription.untilDisconnected(40_000);

				expect([
					await subscription.publishAndReceive(),
					subscription.consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			}, 60_000);

			describe("when the broker closes", () => {
				it("ends a stop still waiting for the end of its pull", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					await using subscription = await ProxiedSubscription.through(proxy);
					const confirming = proxy.stallOn("PING");
					const stopping = subscription.consumer.stop();
					await confirming;

					await subscription.broker.close(unbounded);
					await stopping;

					expect(subscription.consumer.lifetime.state.status).toBe("stopped");
				});
			});

			describe("when it stops", () => {
				it("reports the server's failure to confirm the end of its pull", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					await using subscription = await ProxiedSubscription.through(proxy);
					const failures = new ReadFailures(subscription.consumer);
					const confirming = proxy.stallOn("PING");

					const stopping = subscription.consumer.stop();
					await confirming;
					proxy.refuseNew();
					proxy.sever();
					await stopping;

					expect(failures.causes).toEqual([expect.any(RequestError)]);
				});
			});
		});
	});
});
