import { Subscription, Topic } from "@joaofnds/flume";
import {
	BrokerProfile,
	brokerContractTests,
	declarationCases,
	deliveryCases,
	envelopeCases,
	fenceCases,
	leaseCases,
	lifecycleCases,
	parkingCases,
	parkRefusalCases,
	reconcileCases,
	recordEntryCases,
	redeliveryCases,
	retentionDeadlineCases,
	retireCases,
	retryCases,
	routingCases,
	skeletonCases,
	slotCases,
	topologyLossCases,
} from "@joaofnds/flume-tck";
import {
	DiscardPolicy,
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
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { brokerUrl } from "./broker-url";

const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: 0,
	server: () => {
		let raw: NatsConnection | undefined;
		const connection = async (): Promise<NatsConnection> => {
			raw ??= await connect({ servers: brokerUrl() });
			return raw;
		};
		const manager = async (): Promise<JetStreamManager> =>
			jetstreamManager(await connection());

		return {
			broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
			refusingAcknowledgements: async () =>
				natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: usernamePasswordAuthenticator("noack", "noack"),
				}),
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
				await raw?.close();
			},
		};
	},
};

brokerContractTests(nats, {
	...skeletonCases,
	...declarationCases,
	...deliveryCases,
	...envelopeCases,
	...fenceCases,
	...leaseCases,
	...lifecycleCases,
	...reconcileCases,
	...recordEntryCases,
	...redeliveryCases,
	...retireCases,
	...parkRefusalCases,
	...parkingCases,
	...retryCases,
	...retentionDeadlineCases,
	...routingCases,
	...slotCases,
	...topologyLossCases,
});
