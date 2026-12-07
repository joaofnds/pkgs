import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	subscriptionEntriesFilter,
	subscriptionOfEntrySubject,
	TOPOLOGY_STREAM,
} from "./nats-names";

/** Each subscription of the topic whose entry the topology stream holds. */
export async function declaredSubscriptions(
	manager: JetStreamManager,
	topic: Topic,
): Promise<readonly SubscriptionAddress[]> {
	const { state } = await manager.streams.info(TOPOLOGY_STREAM, {
		subjects_filter: subscriptionEntriesFilter(topic),
	});

	return Object.keys(state.subjects ?? {}).flatMap(
		(subject) => subscriptionOfEntrySubject(topic, subject) ?? [],
	);
}
