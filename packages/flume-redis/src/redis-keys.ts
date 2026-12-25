import { EventId, InvalidNameError, Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

export const ENVELOPE_FIELD = "envelope";
export const DEAD_LETTER_FIELD = "dead-letter";

export function topicStreamKey(topic: Topic): string {
	return topicKey(topic, "stream");
}

export function topicEntryKey(topic: Topic): string {
	return topicKey(topic, "topic");
}

export function publishMarkerKey(topic: Topic, eventId: EventId): string {
	return topicKey(topic, `emit:${eventId.producer}:${eventId.value}`);
}

export function subscriptionEntryKey(sub: SubscriptionAddress): string {
	return topicKey(sub.topic, `sub:${groupName(sub)}`);
}

export function parkingStreamKey(sub: SubscriptionAddress): string {
	return topicKey(sub.topic, `park:${groupName(sub)}`);
}

/** Writing a mark aborts each transaction that watches it. Nothing reads one, so it may expire at once. */
export const MARK_TTL_MS = 1;

export function parkMarkKey(
	sub: SubscriptionAddress,
	{ stream, id }: { readonly stream: string; readonly id: string },
): string {
	return topicKey(sub.topic, `parkmark:${groupName(sub)}:${stream}:${id}`);
}

export function unparkMarkKey(sub: SubscriptionAddress): string {
	return topicKey(sub.topic, `unparkmark:${groupName(sub)}`);
}

export function redriveStreamKey(sub: SubscriptionAddress): string {
	return topicKey(sub.topic, `redrive:${groupName(sub)}`);
}

export function acknowledgedTrimKey(topic: Topic, stream: string): string {
	return topicKey(topic, `acktrim:${stream}`);
}

export function subscriptionIndexKey(topic: Topic): string {
	return topicKey(topic, "subs");
}

export function retainedStartsKey(topic: Topic): string {
	return topicKey(topic, "starts");
}

export function gapsKey(topic: Topic): string {
	return topicKey(topic, "gaps");
}

export function sweepLockKey(topic: Topic): string {
	return topicKey(topic, "sweep");
}

export function sweepIntentKey(topic: Topic): string {
	return topicKey(topic, "intent");
}

export function groupName({
	namespace,
	name,
}: Pick<SubscriptionAddress, "namespace" | "name">): string {
	return `${namespace}:${name}`;
}

export function maybeSubscriptionOfGroup(
	topic: Topic,
	group: string,
): SubscriptionAddress | undefined {
	const [namespace, name, ...rest] = group.split(":");
	if (namespace === undefined || name === undefined || rest.length > 0) {
		return undefined;
	}

	try {
		return new SubscriptionAddress({ topic, namespace, name });
	} catch (cause) {
		if (cause instanceof InvalidNameError) return undefined;

		throw cause;
	}
}

function topicKey(topic: Topic, suffix: string): string {
	return `flume:{${topic.name}}:${suffix}`;
}
