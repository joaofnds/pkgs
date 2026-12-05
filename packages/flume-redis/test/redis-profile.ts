import { Subscription, SystemRandom, Topic } from "@joaofnds/flume";
import { BrokerProfile } from "@joaofnds/flume-tck";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { READ_BLOCK_MS } from "../src/redis-connection";
import {
	DEAD_LETTER_FIELD,
	groupName,
	parkingStreamKey,
	topicStreamKey,
} from "../src/redis-keys";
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
		const users: string[] = [];

		return {
			broker: redisBroker({ url: brokerUrl() }),
			refusingAcknowledgements: async () => {
				const name = `flume-noack-${new SystemRandom().id()}`;
				await (
					await connected()
				).aclSetUser(name, ["on", `>${name}`, "~*", "&*", "+@all", "-xack"]);
				users.push(name);
				const url = new URL(brokerUrl());
				url.username = name;
				url.password = name;
				return redisBroker({ url: url.toString() });
			},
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
			deleteParking: async (subscription: Subscription) => {
				await (await connected()).del(parkingStreamKey(subscription));
			},
			refuseParkingWrites: async () => {
				const fault = await new ServerFaults(await connected()).overMaxmemory();
				return () => fault.end();
			},
			storeParkedRecord: async (
				subscription: Subscription,
				record: Uint8Array,
			) => {
				await (
					await connected()
				).xAdd(parkingStreamKey(subscription), "*", {
					[DEAD_LETTER_FIELD]: Buffer.from(record),
				});
			},
			close: async () => {
				if (!raw.isOpen) return;

				if (users.length > 0) await raw.aclDelUser(users);
				await raw.close();
			},
		};
	},
};
