import { SubscriptionAddress } from "./subscription-address";

export interface TopologyTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export function describeTarget({
	topic,
	subscription,
}: TopologyTarget): string {
	const named = `topic "${topic}"`;
	if (subscription === undefined) return named;

	return `subscription "${subscription}" on ${named}`;
}

export function describeSubscription({
	topic,
	name,
}: SubscriptionAddress): string {
	return describeTarget({ topic: topic.name, subscription: name });
}
