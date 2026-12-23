import { Subscription, Topic } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { BrokerProfile } from "@joaofnds/flume-tck";
import { dropNatsDeliveries, FaultProxy } from "@joaofnds/flume-test-support";
import {
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import {
	connect,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { pullExpiryMs } from "../src/nats-consumer";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	positionName,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { brokerUrl } from "./broker-url";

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
		const { streams, consumers } = await jetstreamManager(connection);
		const opened = opening.move();

		return {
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
				try {
					await consumers.delete(
						topicStreamName(subscription.topic),
						positionName(subscription, instanceId),
					);
				} catch (cause) {
					if (
						!(cause instanceof JetStreamApiError) ||
						(cause.code !== JetStreamApiCodes.ConsumerNotFound &&
							cause.code !== JetStreamApiCodes.StreamNotFound)
					)
						throw cause;
				}
			},
			instancePositionRemoved: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				try {
					await consumers.info(
						topicStreamName(subscription.topic),
						positionName(subscription, instanceId),
					);
					return false;
				} catch (cause) {
					if (
						cause instanceof JetStreamApiError &&
						(cause.code === JetStreamApiCodes.ConsumerNotFound ||
							cause.code === JetStreamApiCodes.StreamNotFound)
					)
						return true;

					throw cause;
				}
			},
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
