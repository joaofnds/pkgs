import { Topic } from "@joaofnds/flume";
import {
	BrokerProfile,
	brokerContractTests,
	declarationCases,
	deliveryCases,
	lifecycleCases,
	routingCases,
	skeletonCases,
} from "@joaofnds/flume-tck";
import { jetstreamManager, RetentionPolicy } from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName, topicSubject } from "../src/nats-names";
import { brokerUrl } from "./broker-url";

const nats: BrokerProfile = {
	name: "NATS",
	deliveryTimeoutMs: 10_000,
	server: () => {
		let raw: NatsConnection | undefined;

		return {
			broker: natsBroker({ servers: [brokerUrl()] }),
			createDriftedTopic: async (topic: Topic) => {
				raw = await connect({ servers: brokerUrl() });
				const manager = await jetstreamManager(raw);
				await manager.streams.add({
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
	...lifecycleCases,
	...routingCases,
});
