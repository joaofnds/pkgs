import { SubscriptionAddress } from "./subscription-address";

export interface TopologyTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export function describeTarget({
	topic,
	subscription,
}: TopologyTarget): string {
	return subscription === undefined
		? `topic ${topic}`
		: `subscription ${subscription} on ${topic}`;
}

export function describeSubscription({
	topic,
	name,
}: SubscriptionAddress): string {
	return describeTarget({ topic: topic.name, subscription: name });
}
