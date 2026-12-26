import { Topic } from "@joaofnds/flume";

import { TotalsByConsumer, totalsWith } from "./gap-totals";
import { JetStreamSession } from "./jetstream-session";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	maybeSubscriptionOfPosition,
	topicStreamName,
} from "./nats-names";
import {
	positionGaps,
	positionOf,
	removedOutside,
	StreamPurge,
} from "./position-gaps";

export async function purgeGaps(
	connection: JetStreamSession["connection"],
	topic: Topic,
	purge: StreamPurge,
): Promise<TotalsByConsumer> {
	const consumers = await listedConsumers(connection, topicStreamName(topic));
	let gaps: TotalsByConsumer = {};

	for (const consumer of consumers) {
		const subscription = maybeSubscriptionOfPosition(topic, consumer.name);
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
