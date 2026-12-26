import { Topic } from "@joaofnds/flume";
import {
	BroadcastPositions,
	LedgerDestination,
	PendingDeliveries,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { Envelope } from "@joaofnds/flume/adapter/testing";
import { JetStreamManager } from "@nats-io/jetstream";

import {
	consumerName,
	instancePositionName,
	topicStreamName,
} from "../../src/nats-names";

export type JetStreamRead = <T>(
	read: (manager: JetStreamManager) => Promise<T>,
) => Promise<T>;

export function storedEventsIn(read: JetStreamRead): StoredEvents {
	return {
		has: ({ topic, eventId }) =>
			read(async (manager) => {
				const stream = topicStreamName(new Topic(topic));
				const info = await manager.streams.info(stream);

				for (
					let seq = info.state.first_seq;
					seq <= info.state.last_seq;
					seq++
				) {
					const stored = await manager.streams.getMessage(stream, { seq });
					if (stored && Envelope.parse(stored.data).id.value === eventId) {
						return true;
					}
				}

				return false;
			}),
	};
}

export function positionsIn(read: JetStreamRead): BroadcastPositions {
	return {
		has: (position) =>
			read(async (manager) => {
				const stream = topicStreamName(position.subscription.topic);

				for await (const consumer of manager.consumers.list(stream)) {
					if (consumer.name === instancePositionName(position)) return true;
				}

				return false;
			}),
	};
}

export function pendingIn(read: JetStreamRead): PendingDeliveries {
	return {
		count: (destination) =>
			read(async (manager) => {
				const info = await manager.consumers.info(
					topicStreamName(new Topic(destination.topic)),
					consumerOf(destination),
				);
				return info.num_ack_pending;
			}),
	};
}

function consumerOf(destination: LedgerDestination): string {
	const subscription = new SubscriptionAddress({
		topic: new Topic(destination.topic),
		namespace: destination.namespace,
		name: destination.subscription,
	});

	if (destination.instanceId === undefined) return consumerName(subscription);

	return instancePositionName({
		subscription,
		instanceId: destination.instanceId,
	});
}
