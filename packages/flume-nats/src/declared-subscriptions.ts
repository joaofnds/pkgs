import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	maybeSubscriptionOfEntrySubject,
	subscriptionEntriesFilter,
	TOPOLOGY_STREAM,
} from "./nats-names";

export async function declaredSubscriptions(
	manager: JetStreamManager,
	topic: Topic,
): Promise<readonly SubscriptionAddress[]> {
	const { state } = await manager.streams.info(TOPOLOGY_STREAM, {
		subjects_filter: subscriptionEntriesFilter(topic),
	});

	return Object.keys(state.subjects ?? {}).flatMap(
		(subject) => maybeSubscriptionOfEntrySubject(topic, subject) ?? [],
	);
}
