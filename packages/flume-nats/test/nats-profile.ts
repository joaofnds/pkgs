import {
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { BrokerProfile } from "@joaofnds/flume-tck";
import { dropNatsDeliveries, FaultProxy } from "@joaofnds/flume-test-support";
import {
	DiscardPolicy,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import {
	connect,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { unlessMissing } from "../src/jetstream-answers";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	positionName,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { pullExpiryMs } from "../src/pull-expiry";
import { brokerUrl } from "./broker-url";
import { positionParts } from "./support/position-parts";

export const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: 0,
	gapCountBound: "atMost",
	capsTopicBytes: true,
	server: async () => {
		await using opening = new AsyncDisposableStack();
		const connection = await connect({ servers: brokerUrl() });

		opening.defer(() => connection.close());

		const manager = await jetstreamManager(connection);
		const { streams, consumers } = manager;
		const opened = opening.move();

		return {
			clock: new SystemClock(),
			random: new SystemRandom(),
			broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
			deduplicating: natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				deduplication: true,
			}),
			refusingAcknowledgements: async () =>
				natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: usernamePasswordAuthenticator("noack", "noack"),
				}),
			losingADelivery: async (subscription: Subscription) => {
				const proxy = opened.use(await FaultProxy.start(brokerUrl()));
				let lost = false;

				proxy.filterConnections(() =>
					dropNatsDeliveries(
						`$JS.ACK.${topicStreamName(subscription.topic)}.${consumerName(subscription)}.`,
						() => {
							if (lost) return false;

							lost = true;

							return true;
						},
					),
				);

				return {
					broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
					readAgainWithinMs: pullExpiryMs(MIN_LEASE_MS),
				};
			},
			createDriftedTopic: async (topic: Topic) => {
				await streams.add({
					name: topicStreamName(topic),
					subjects: [topicSubject(topic)],
					retention: RetentionPolicy.Limits,
					max_msgs: 10,
				});
				return [
					{ field: "retention", declared: "interest", actual: "limits" },
					{ field: "discard", declared: "new", actual: "old" },
					{ field: "max_msgs", declared: -1, actual: 10 },
				];
			},
			deleteTopic: async (topic: Topic) => {
				await streams.delete(topicStreamName(topic));
			},
			deletePosition: async (subscription: Subscription) => {
				await consumers.delete(
					topicStreamName(subscription.topic),
					consumerName(subscription),
				);
			},
			deleteInstancePosition: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				await unlessMissing(() =>
					consumers.delete(
						topicStreamName(subscription.topic),
						positionName(subscription, instanceId),
					),
				);
			},
			instancePositionRemoved: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				const position = await unlessMissing(() =>
					consumers.info(
						topicStreamName(subscription.topic),
						positionName(subscription, instanceId),
					),
				);

				return position === undefined;
			},
			topicHeld: async (topic: Topic) => {
				const stream = await unlessMissing(() =>
					streams.info(topicStreamName(topic)),
				);

				return stream !== undefined;
			},
			topicLength: async (topic: Topic) => {
				const stream = await unlessMissing(() =>
					streams.info(topicStreamName(topic)),
				);

				return stream?.state.messages ?? 0;
			},
			positionParts: (subscription: Subscription) =>
				positionParts(manager, subscription),
			pendingDeliveries: async (subscription: Subscription) => {
				const { num_ack_pending } = await consumers.info(
					topicStreamName(subscription.topic),
					consumerName(subscription),
				);
				return num_ack_pending;
			},
			deleteParking: async (subscription: Subscription) => {
				await streams.delete(parkingStreamName(subscription.topic));
			},
			refuseParkingWrites: async (subscription: Subscription) => {
				const name = parkingStreamName(subscription.topic);
				const { config } = await streams.info(name);

				await streams.update(name, {
					max_bytes: 1,
					discard: DiscardPolicy.New,
				});

				return async () => {
					await streams.update(name, {
						max_bytes: config.max_bytes,
						discard: config.discard,
					});
				};
			},
			storeParkedRecord: async (
				subscription: Subscription,
				record: Uint8Array,
			) => {
				await jetstream(connection).publish(
					parkingSubject(subscription),
					record,
				);
			},
			close: () => opened.disposeAsync(),
		};
	},
};
