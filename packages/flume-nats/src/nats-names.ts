import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export const TOPOLOGY_STREAM = "flume_topology";

function mapped(name: string): string {
	return name.replaceAll(".", "_");
}

function unmapped(token: string): string {
	return token.replaceAll("_", ".");
}

export function topicStreamName(topic: Topic): string {
	return `flume__${mapped(topic.name)}`;
}

export function topicSubject(topic: Topic): string {
	return `flume.t.${mapped(topic.name)}`;
}

export function consumerName(sub: SubscriptionAddress): string {
	return `${mapped(sub.namespace)}__${mapped(sub.name)}`;
}

export function topicEntrySubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.topic.${mapped(topic.name)}`;
}

export function subscriptionEntrySubject(sub: SubscriptionAddress): string {
	return `${TOPOLOGY_STREAM}.sub.${mapped(sub.topic.name)}.${mapped(sub.namespace)}.${mapped(sub.name)}`;
}

function subscriptionEntriesPrefix(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.sub.${mapped(topic.name)}.`;
}

export function subscriptionEntriesFilter(topic: Topic): string {
	return `${subscriptionEntriesPrefix(topic)}>`;
}

export function subscriptionOfEntrySubject(
	topic: Topic,
	subject: string,
): SubscriptionAddress {
	const [namespace = "", name = ""] = subject
		.slice(subscriptionEntriesPrefix(topic).length)
		.split(".");

	return new SubscriptionAddress({
		topic,
		namespace: unmapped(namespace),
		name: unmapped(name),
	});
}

export function pullSubject(sub: SubscriptionAddress): string {
	return `$JS.API.CONSUMER.MSG.NEXT.${topicStreamName(sub.topic)}.${consumerName(sub)}`;
}
