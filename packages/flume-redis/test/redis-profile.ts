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
import { REDELIVERY_CHECK_PERIOD_MS } from "../src/redelivery-check";
import { READ_SOCKET_TIMEOUT_MS } from "../src/redis-connection";
import {
	DEAD_LETTER_FIELD,
	groupName,
	parkingStreamKey,
	topicStreamKey,
} from "../src/redis-keys";
import { CHECK_INTERVAL_MS } from "../src/redis-liveness";
import { positionOf } from "../src/redis-position";
import { brokerUrl } from "./broker-url";
import { positionParts } from "./support/position-parts";
import { RedisClient } from "./support/redis-client";
import { serverUser } from "./support/server-user";
import { streamGroups } from "./support/stream-groups";
import { writesToAllButParkings } from "./support/writes-to-all-but-parkings";

const EVERYTHING = ["~*", "&*", "+@all"];

export const redis: BrokerProfile = {
	name: "Redis",
	deliveryTimeoutMs: 10_000,
	retryLatenessMs: REDELIVERY_CHECK_PERIOD_MS,
	gapCountBound: "exact",
	capsTopicBytes: false,
	server: async () => {
		await using opening = new AsyncDisposableStack();
		const inspector: RedisClient = createClient({ url: brokerUrl() });

		await inspector.connect();
		opening.defer(() => inspector.close());

		const user = opening.use(await serverUser(inspector, EVERYTHING));
		const opened = opening.move();

		return {
			clock: new SystemClock(),
			random: new SystemRandom(),
			broker: redisBroker({ url: user.url }),
			deduplicating: redisBroker({ url: user.url, deduplication: true }),
			refusingAcknowledgements: async () => {
				const refused = opened.use(
					await serverUser(inspector, [...EVERYTHING, "-xack"]),
				);
				return redisBroker({ url: refused.url });
			},
			losingADelivery: async (subscription: Subscription) => {
				const proxy = opened.use(await FaultProxy.start(brokerUrl()));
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
				await inspector.xAdd(topicStreamKey(topic), "*", {
					created: "elsewhere",
				});
				return [];
			},
			deleteTopic: async (topic: Topic) => {
				await inspector.del(topicStreamKey(topic));
			},
			deletePosition: async (subscription: Subscription) => {
				await inspector.xGroupDestroy(
					topicStreamKey(subscription.topic),
					groupName(subscription),
				);
			},
			deleteInstancePosition: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				const stream = topicStreamKey(subscription.topic);
				try {
					await inspector.xGroupDestroy(
						stream,
						positionOf(subscription, instanceId).group,
					);
				} catch (cause) {
					if ((await inspector.exists(stream)) === 1) throw cause;
				}
			},
			instancePositionRemoved: async (
				subscription: Subscription,
				instanceId: string,
			) => {
				const { group } = positionOf(subscription, instanceId);
				const groups = await streamGroups(
					inspector,
					topicStreamKey(subscription.topic),
				);

				return !groups.includes(group);
			},
			topicHeld: async (topic: Topic) =>
				(await inspector.exists(topicStreamKey(topic))) === 1,
			topicLength: (topic: Topic) => inspector.xLen(topicStreamKey(topic)),
			positionParts: (subscription: Subscription) =>
				positionParts(inspector, subscription),
			pendingDeliveries: async (subscription: Subscription) => {
				const { pending } = await inspector.xPending(
					topicStreamKey(subscription.topic),
					groupName(subscription),
				);
				return pending;
			},
			deleteParking: async (subscription: Subscription) => {
				await inspector.del(parkingStreamKey(subscription));
			},
			refuseParkingWrites: async ({ topic }: Subscription) => {
				await inspector.aclSetUser(user.name, writesToAllButParkings(topic));

				return async () => {
					await inspector.aclSetUser(user.name, EVERYTHING);
				};
			},
			storeParkedRecord: async (
				subscription: Subscription,
				record: Uint8Array,
			) => {
				await inspector.xAdd(parkingStreamKey(subscription), "*", {
					[DEAD_LETTER_FIELD]: Buffer.from(record),
				});
			},
			close: () => opened.disposeAsync(),
		};
	},
};
