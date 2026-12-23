import {
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { BrokerProfile } from "@joaofnds/flume-tck";
import { FaultProxy, holdRedisRepliesFrom } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { READ_BLOCK_MS, READ_SOCKET_TIMEOUT_MS } from "../src/redis-connection";
import {
	DEAD_LETTER_FIELD,
	groupName,
	parkingStreamKey,
	topicStreamKey,
} from "../src/redis-keys";
import { CHECK_INTERVAL_MS } from "../src/redis-liveness";
import { positionOf } from "../src/redis-position";
import { brokerUrl } from "./broker-url";
import { ServerFaults } from "./server-faults";

export const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: READ_BLOCK_MS,
	gapCountBound: "exact",
	capsTopicBytes: false,
	server: () => {
		const raw: ReturnType<typeof createClient> = createClient({
			url: brokerUrl(),
		});
		const connected = async () => {
			if (!raw.isOpen) await raw.connect();
			return raw;
		};
		const users: string[] = [];
		const proxies: FaultProxy[] = [];

		return {
			broker: redisBroker({ url: brokerUrl() }),
			deduplicating: redisBroker({ url: brokerUrl(), deduplication: true }),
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
			losingADelivery: async (subscription: Subscription) => {
				const proxy = await FaultProxy.start(brokerUrl());
				proxies.push(proxy);
				let lost = false;
				proxy.filterConnections(() =>
					holdRedisRepliesFrom(topicStreamKey(subscription.topic), () => {
						if (lost) return false;

						lost = true;
						return true;
					}),
				);
				return {
					broker: redisBroker({ url: proxy.url }),
					readAgainWithinMs: CHECK_INTERVAL_MS + READ_SOCKET_TIMEOUT_MS,
				};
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
			deleteInstancePosition: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				const client = await connected();
				const stream = topicStreamKey(subscription.topic);
				try {
					await client.xGroupDestroy(
						stream,
						positionOf(subscription, instanceId).group,
					);
				} catch (cause) {
					if ((await client.exists(stream)) === 1) throw cause;
				}
			},
			instancePositionRemoved: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				const client = await connected();
				const stream = topicStreamKey(subscription.topic);
				if ((await client.exists(stream)) === 0) return true;

				const { group } = positionOf(subscription, instanceId);
				const groups = await client.xInfoGroups(stream);
				return !groups.some(({ name }) => name === group);
			},
			pendingDeliveries: async (subscription: Subscription) => {
				const { pending } = await (
					await connected()
				).xPending(topicStreamKey(subscription.topic), groupName(subscription));
				return pending;
			},
			deleteParking: async (subscription: Subscription) => {
				await (await connected()).del(parkingStreamKey(subscription));
			},
			refuseParkingWrites: async () => {
				const fault = await new ServerFaults(
					await connected(),
					new SystemClock(),
				).overMaxmemory();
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
				for (const proxy of proxies) proxy.close();
				if (!raw.isOpen) return;

				if (users.length > 0) await raw.aclDelUser(users);
				await raw.close();
			},
		};
	},
};
