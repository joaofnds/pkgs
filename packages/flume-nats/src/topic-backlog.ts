import {
	SubscriptionAddress,
	SubscriptionBacklog,
	Topic,
} from "@joaofnds/flume";
import { ConsumerInfo, JetStreamManager } from "@nats-io/jetstream";
import { declaredSubscriptions } from "./declared-subscriptions";
import { unlessMissing } from "./jetstream-answers";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	topicStreamName,
} from "./nats-names";

/** Looks up each declared subscription's competing consumer by name, so the backlog lists none of the topic's broadcast consumers. */
export async function topicBacklog(
	manager: JetStreamManager,
	topic: Topic,
): Promise<readonly SubscriptionBacklog[]> {
	const parked = await parkedBySubject(manager, topic);
	const subscriptions = await declaredSubscriptions(manager, topic);
	const backlogs = await Promise.all(
		subscriptions.map(async (subscription) => {
			const consumer = await competingConsumer(manager, subscription);
			if (consumer === undefined) return [];

			return [
				{
					subscription,
					lag: consumer.num_pending,
					parked: parked[parkingSubject(subscription)] ?? 0,
				},
			];
		}),
	);

	return backlogs.flat();
}

function competingConsumer(
	manager: JetStreamManager,
	subscription: SubscriptionAddress,
): Promise<ConsumerInfo | undefined> {
	return unlessMissing(() =>
		manager.consumers.info(
			topicStreamName(subscription.topic),
			consumerName(subscription),
		),
	);
}

async function parkedBySubject(
	manager: JetStreamManager,
	topic: Topic,
): Promise<Readonly<Record<string, number>>> {
	const parking = await unlessMissing(() =>
		manager.streams.info(parkingStreamName(topic), {
			subjects_filter: parkingSubjects(topic),
		}),
	);

	return parking?.state.subjects ?? {};
}
