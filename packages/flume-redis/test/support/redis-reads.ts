import { Topic } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import {
	BroadcastPositions,
	PendingDeliveries,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { createClient, RESP_TYPES } from "redis";
import { ENVELOPE_FIELD, topicStreamKey } from "../../src/redis-keys";
import { instancePositionGroup } from "../../src/redis-position";
import { groupOf } from "./group-of";

export type RedisClient = ReturnType<typeof createClient>;

/** Runs one read against the server, apart from flume. */
export type RedisRead = <T>(
	read: (client: RedisClient) => Promise<T>,
) => Promise<T>;

/** Reads whether the topic's stream holds the event. */
export function storedEventsIn(read: RedisRead): StoredEvents {
	return {
		has: ({ topic, eventId }) =>
			read(async (client) => {
				const entries = await client
					.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
					.xRange(topicStreamKey(new Topic(topic)), "-", "+");
				return (entries ?? []).some(
					({ message }) =>
						Envelope.parse(message[ENVELOPE_FIELD]).id.value === eventId,
				);
			}),
	};
}

/** Reads whether the topic's stream holds the instance's broadcast group. */
export function positionsIn(read: RedisRead): BroadcastPositions {
	return {
		has: (position) =>
			read(async (client) => {
				const groups = await client.xInfoGroups(
					topicStreamKey(position.subscription.topic),
				);
				return groups.some(
					({ name }) => String(name) === instancePositionGroup(position),
				);
			}),
	};
}

/** Reads how many deliveries the destination's group holds pending. */
export function pendingIn(read: RedisRead): PendingDeliveries {
	return {
		count: (destination) =>
			read(async (client) => {
				const { stream, group } = groupOf(destination);
				const { pending } = await client.xPending(stream, group);
				return pending;
			}),
	};
}
