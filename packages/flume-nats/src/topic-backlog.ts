import { Topic } from "@joaofnds/flume";
import {
	SubscriptionAddress,
	SubscriptionBacklog,
} from "@joaofnds/flume/adapter";
import { ConsumerInfo, JetStreamManager } from "@nats-io/jetstream";

import { declaredSubscriptions } from "./declared-subscriptions";
import { maybeMissing } from "./jetstream-answers";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	topicStreamName,
} from "./nats-names";

type ParkedBySubject = Readonly<Record<string, number>>;

export async function topicBacklog(
	manager: JetStreamManager,
	topic: Topic,
): Promise<readonly SubscriptionBacklog[]> {
	const parked = await parkedBySubject(manager, topic);
	const subscriptions = await declaredSubscriptions(manager, topic);
	const backlogs = await Promise.all(
		subscriptions.map(async (subscription) => {
			const consumer = await maybeCompetingConsumer(manager, subscription);
			if (consumer === undefined) return [];

			return [
				{
					subscription,
					lag: consumer.num_pending,
					parked: parkedUnder(parked, parkingSubject(subscription)),
				},
			];
		}),
	);

	return backlogs.flat();
}

function parkedUnder(parked: ParkedBySubject, subject: string): number {
	const count = parked[subject];
	if (count === undefined) return 0;

	return count;
}

function maybeCompetingConsumer(
	manager: JetStreamManager,
	subscription: SubscriptionAddress,
): Promise<ConsumerInfo | undefined> {
	return maybeMissing(() =>
		manager.consumers.info(
			topicStreamName(subscription.topic),
			consumerName(subscription),
		),
	);
}

async function parkedBySubject(
	manager: JetStreamManager,
	topic: Topic,
): Promise<ParkedBySubject> {
	const parking = await maybeMissing(() =>
		manager.streams.info(parkingStreamName(topic), {
			subjects_filter: parkingSubjects(topic),
		}),
	);
	return parking?.state.subjects ?? {};
}
