import { Subscription, Topic } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import {
	BrokerProfile,
	backlogCases,
	broadcastCases,
	brokerContractTests,
	byteLimitCases,
	declarationCases,
	deliveryCases,
	envelopeCases,
	exactGapCountCases,
	fenceCases,
	leaseCases,
	lifecycleCases,
	parkingCases,
	parkRefusalCases,
	publishDeduplicationCases,
	reconcileCases,
	recordEntryCases,
	redeliveryCases,
	retentionDeadlineCases,
	retentionStrategyCases,
	retireCases,
	retryCases,
	routingCases,
	skeletonCases,
	slotCases,
	stopCases,
	topicLimitCases,
	topologyLossCases,
} from "@joaofnds/flume-tck";
import { dropNatsDeliveries, FaultProxy } from "@joaofnds/flume-test-support";
import {
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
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

const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: 0,
	gapCountBound: "atMost",
	server: () => {
		let raw: NatsConnection | undefined;
		const connection = async (): Promise<NatsConnection> => {
			raw ??= await connect({ servers: brokerUrl() });
			return raw;
		};
		const proxies: FaultProxy[] = [];
		const manager = async (): Promise<JetStreamManager> =>
			jetstreamManager(await connection());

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
				const proxy = await FaultProxy.start(brokerUrl());
				proxies.push(proxy);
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
				const streams = (await manager()).streams;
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
				await (await manager()).streams.delete(topicStreamName(topic));
			},
			deletePosition: async (subscription: Subscription) => {
				await (
					await manager()
				).consumers.delete(
					topicStreamName(subscription.topic),
					consumerName(subscription),
				);
			},
			deleteInstancePosition: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				try {
					await (
						await manager()
					).consumers.delete(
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
					await (
						await manager()
					).consumers.info(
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
			deleteParking: async (subscription: Subscription) => {
				await (
					await manager()
				).streams.delete(parkingStreamName(subscription.topic));
			},
			refuseParkingWrites: async (subscription: Subscription) => {
				const streams = (await manager()).streams;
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
				await jetstream(await connection()).publish(
					parkingSubject(subscription),
					record,
				);
			},
			close: async () => {
				for (const proxy of proxies) proxy.close();
				await raw?.close();
			},
		};
	},
};

brokerContractTests(nats, {
	...backlogCases,
	...skeletonCases,
	...broadcastCases,
	...declarationCases,
	...deliveryCases,
	...envelopeCases,
	...exactGapCountCases,
	...fenceCases,
	...leaseCases,
	...lifecycleCases,
	...reconcileCases,
	...recordEntryCases,
	...redeliveryCases,
	...retireCases,
	...parkRefusalCases,
	...parkingCases,
	...publishDeduplicationCases,
	...retryCases,
	...retentionDeadlineCases,
	...retentionStrategyCases,
	...routingCases,
	...slotCases,
	...stopCases,
	...topicLimitCases,
	...byteLimitCases,
	...topologyLossCases,
});
