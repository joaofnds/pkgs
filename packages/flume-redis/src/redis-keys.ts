import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export const ENVELOPE_FIELD = "envelope";

export function topicStreamKey(topic: Topic): string {
	return `flume:{${topic.name}}:stream`;
}

export function topicEntryKey(topic: Topic): string {
	return `flume:{${topic.name}}:topic`;
}

export function subscriptionEntryKey(sub: SubscriptionAddress): string {
	return `flume:{${sub.topic.name}}:sub:${groupName(sub)}`;
}

export function subscriptionIndexKey(topic: Topic): string {
	return `flume:{${topic.name}}:subs`;
}

export function groupName(sub: SubscriptionAddress): string {
	return `${sub.namespace}:${sub.name}`;
}
