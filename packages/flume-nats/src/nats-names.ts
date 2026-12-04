import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export const TOPOLOGY_STREAM = "flume_topology";

function mapped(name: string): string {
	return name.replaceAll(".", "_");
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

export function pullSubject(sub: SubscriptionAddress): string {
	return `$JS.API.CONSUMER.MSG.NEXT.${topicStreamName(sub.topic)}.${consumerName(sub)}`;
}
