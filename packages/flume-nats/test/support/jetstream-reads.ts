import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import {
	BroadcastPositions,
	LedgerDestination,
	PendingDeliveries,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	consumerName,
	instancePositionName,
	topicStreamName,
} from "../../src/nats-names";

/** Runs one read against the server's JetStream, apart from flume. */
export type JetStreamRead = <T>(
	read: (manager: JetStreamManager) => Promise<T>,
) => Promise<T>;

/** Reads whether the topic's stream holds the event. */
export function storedEventsIn(read: JetStreamRead): StoredEvents {
	return {
		has: ({ topic, eventId }) =>
			read(async (manager) => {
				const stream = topicStreamName(new Topic(topic));
				const { state } = await manager.streams.info(stream);
				for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
					const stored = await manager.streams.getMessage(stream, { seq });
					if (stored && Envelope.parse(stored.data).id.value === eventId)
						return true;
				}
				return false;
			}),
	};
}

/** Reads whether the topic's stream holds the instance's broadcast consumer. */
export function positionsIn(read: JetStreamRead): BroadcastPositions {
	return {
		has: (position) =>
			read(async (manager) => {
				const stream = topicStreamName(position.subscription.topic);
				for await (const { name } of manager.consumers.list(stream))
					if (name === instancePositionName(position)) return true;
				return false;
			}),
	};
}

/** Reads how many deliveries the destination's consumer holds pending. */
export function pendingIn(read: JetStreamRead): PendingDeliveries {
	return {
		count: (destination) =>
			read(async (manager) => {
				const { num_ack_pending } = await manager.consumers.info(
					topicStreamName(new Topic(destination.topic)),
					consumerOf(destination),
				);
				return num_ack_pending;
			}),
	};
}

/** The consumer a destination reads its topic through, which for a broadcast destination is its own instance's. */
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
