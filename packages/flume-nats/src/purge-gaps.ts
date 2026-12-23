import { Topic } from "@joaofnds/flume";
import { TotalsByConsumer, totalsWith } from "./gap-totals";
import { JetStreamSession } from "./jetstream-session";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	subscriptionOfPosition,
	topicStreamName,
} from "./nats-names";
import {
	positionGaps,
	positionOf,
	removedOutside,
	StreamPurge,
} from "./position-gaps";

/** What the purge takes from each subscription that has not read it, summed over each instance's position of a broadcast subscription, and each removal outside flume it has yet to count. */
export async function purgeGaps(
	connection: JetStreamSession["connection"],
	topic: Topic,
	purge: StreamPurge,
): Promise<TotalsByConsumer> {
	const consumers = await listedConsumers(connection, topicStreamName(topic));
	let gaps: TotalsByConsumer = {};

	for (const consumer of consumers) {
		const subscription = subscriptionOfPosition(topic, consumer.name);
		if (subscription === undefined) continue;

		const position = positionOf(consumer);

		gaps = totalsWith(gaps, {
			counts: {
				[consumerName(subscription)]: {
					...positionGaps(position, purge),
					unknown: removedOutside(position, purge) ? 1 : 0,
				},
			},
		});
	}

	return gaps;
}
