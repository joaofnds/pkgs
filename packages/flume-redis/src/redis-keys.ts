import {
	EventId,
	InvalidNameError,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";

export const ENVELOPE_FIELD = "envelope";
export const DEAD_LETTER_FIELD = "dead-letter";

export function topicStreamKey(topic: Topic): string {
	return `flume:{${topic.name}}:stream`;
}

export function topicEntryKey(topic: Topic): string {
	return `flume:{${topic.name}}:topic`;
}

/** Held for the topic's deduplication window by the deduplicated emit that stored the event. */
export function publishMarkerKey(topic: Topic, eventId: EventId): string {
	return `flume:{${topic.name}}:emit:${eventId.producer}:${eventId.value}`;
}

export function subscriptionEntryKey(sub: SubscriptionAddress): string {
	return `flume:{${sub.topic.name}}:sub:${groupName(sub)}`;
}

export function parkingStreamKey(sub: SubscriptionAddress): string {
	return `flume:{${sub.topic.name}}:park:${groupName(sub)}`;
}

/** How long a mark stays, since only the write itself aborts the transactions that watch it. */
export const MARK_TTL_MS = 1;

/** Written by the transaction that parks the entry `id` of `stream`, so another park of the same delivery that overlaps it aborts. */
export function parkMarkKey(
	sub: SubscriptionAddress,
	{ stream, id }: { readonly stream: string; readonly id: string },
): string {
	return `flume:{${sub.topic.name}}:parkmark:${groupName(sub)}:${stream}:${id}`;
}

/** Written by each transaction that takes messages out of the parking of `sub`, so a redrive that read one of them aborts. */
export function unparkMarkKey(sub: SubscriptionAddress): string {
	return `flume:{${sub.topic.name}}:unparkmark:${groupName(sub)}`;
}

export function redriveStreamKey(sub: SubscriptionAddress): string {
	return `flume:{${sub.topic.name}}:redrive:${groupName(sub)}`;
}

/** Held for a second by the instance running the acknowledged trim on `stream`. */
export function acknowledgedTrimKey(topic: Topic, stream: string): string {
	return `flume:{${topic.name}}:acktrim:${stream}`;
}

export function subscriptionIndexKey(topic: Topic): string {
	return `flume:{${topic.name}}:subs`;
}

export function retainedStartsKey(topic: Topic): string {
	return `flume:{${topic.name}}:starts`;
}

export function gapsKey(topic: Topic): string {
	return `flume:{${topic.name}}:gaps`;
}

/** Held for a sweep period by the instance sweeping `topic`. */
export function sweepLockKey(topic: Topic): string {
	return `flume:{${topic.name}}:sweep`;
}

export function sweepIntentKey(topic: Topic): string {
	return `flume:{${topic.name}}:intent`;
}

export function groupName(sub: SubscriptionAddress): string {
	return `${sub.namespace}:${sub.name}`;
}

export function subscriptionOfGroup(
	topic: Topic,
	group: string,
): SubscriptionAddress | undefined {
	const [namespace, name, ...rest] = group.split(":");
	if (namespace === undefined || name === undefined || rest.length > 0)
		return undefined;

	try {
		return new SubscriptionAddress({ topic, namespace, name });
	} catch (cause) {
		if (cause instanceof InvalidNameError) return undefined;

		throw cause;
	}
}
