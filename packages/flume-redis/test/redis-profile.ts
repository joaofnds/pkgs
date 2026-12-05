import { Subscription, Topic } from "@joaofnds/flume";
import { BrokerProfile } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { READ_BLOCK_MS } from "../src/redis-connection";
import { groupName, topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { ServerFaults } from "./server-faults";

export const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: READ_BLOCK_MS,
	server: () => {
		const raw: ReturnType<typeof createClient> = createClient({
			url: brokerUrl(),
		});
		const connected = async () => {
			if (!raw.isOpen) await raw.connect();
			return raw;
		};

		return {
			broker: redisBroker({ url: brokerUrl() }),
			createDriftedTopic: async (topic: Topic) => {
				const client = await connected();
				await client.xAdd(topicStreamKey(topic), "*", { created: "elsewhere" });
				return [];
			},
			deleteTopic: async (topic: Topic) => {
				const client = await connected();
				await client.del(topicStreamKey(topic));
			},
			deletePosition: async (subscription: Subscription) => {
				const client = await connected();
				await client.xGroupDestroy(
					topicStreamKey(subscription.topic),
					groupName(subscription),
				);
			},
			refuseParkingWrites: async () => {
				const fault = await new ServerFaults(await connected()).overMaxmemory();
				return () => fault.end();
			},
			close: async () => {
				if (raw.isOpen) await raw.close();
			},
		};
	},
};
