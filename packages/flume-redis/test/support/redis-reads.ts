import { Topic } from "@joaofnds/flume";
import {
	BroadcastPositions,
	PendingDeliveries,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { Envelope } from "@joaofnds/flume/adapter/testing";
import { RESP_TYPES } from "redis";

import { ENVELOPE_FIELD, topicStreamKey } from "../../src/redis-keys";
import { instancePositionGroup } from "../../src/redis-position";
import { groupOf } from "./group-of";
import { RedisClient } from "./redis-client";

export type RedisRead = <T>(
	read: (client: RedisClient) => Promise<T>,
) => Promise<T>;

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

export function pendingIn(read: RedisRead): PendingDeliveries {
	return {
		count: (destination) =>
			read(async (client) => {
				const { stream, group } = groupOf(destination);
				const summary = await client.xPending(stream, group);

				return summary.pending;
			}),
	};
}
