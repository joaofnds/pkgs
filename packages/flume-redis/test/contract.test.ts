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
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";

const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	server: () => {
		const raw = createClient({ url: brokerUrl() });

		return {
			broker: redisBroker({ url: brokerUrl() }),
			createDriftedTopic: async (topic: Topic) => {
				await raw.connect();
				await raw.xAdd(topicStreamKey(topic), "*", { created: "elsewhere" });
				return [];
			},
			close: async () => {
				if (raw.isOpen) await raw.close();
			},
		};
	},
};

brokerContractTests(redis, {
	...skeletonCases,
	...declarationCases,
	...deliveryCases,
	...lifecycleCases,
	...routingCases,
});
