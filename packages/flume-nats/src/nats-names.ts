import {
	DeliveryMode,
	InstancePosition,
	InvalidNameError,
	isInstanceId,
	ParkingAddress,
	Subscription,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";

export const TOPOLOGY_STREAM = "flume_topology";
const BROADCAST_MARKER = "b";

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

export function parkingStreamName(topic: Topic): string {
	return `${topicStreamName(topic)}__park`;
}

export function parkingSubjects(topic: Topic): string {
	return `flume.p.${mapped(topic.name)}.>`;
}

export function parkingSubject(sub: SubscriptionAddress): string {
	return `flume.p.${mapped(sub.topic.name)}.${mapped(sub.namespace)}.${mapped(sub.name)}`;
}

export function redriveStreamName(topic: Topic): string {
	return `${topicStreamName(topic)}__redrive`;
}

export function redriveSubjects(topic: Topic): string {
	return `flume.r.${mapped(topic.name)}.>`;
}

export function redriveSubject(sub: SubscriptionAddress): string {
	return `flume.r.${mapped(sub.topic.name)}.${mapped(sub.namespace)}.${mapped(sub.name)}`;
}

/** A stream as one incarnation: a stream deleted and created again under its name restarts its sequences at 1. */
export interface StreamOrigin {
	readonly stream: string;
	readonly createdMs: number;
}

export interface StreamPosition extends StreamOrigin {
	readonly sequence: number;
}

export function parkMessageId(
	destination: ParkingAddress,
	source: StreamPosition,
): string {
	return `park:${destination.namespace}:${destination.subscription}:${source.stream}@${source.createdMs}:${source.sequence}`;
}

export function redriveMessageId(source: StreamPosition): string {
	return `redrive:${source.stream}@${source.createdMs}:${source.sequence}`;
}

export function consumerName(sub: SubscriptionAddress): string {
	return `${mapped(sub.namespace)}__${mapped(sub.name)}`;
}

/** The consumer a subscription reads its topic stream through in one instance. */
export function positionName(sub: Subscription, instanceId: string): string {
	if (sub.delivery === DeliveryMode.Broadcast)
		return instancePositionName({ subscription: sub, instanceId });

	return consumerName(sub);
}

export function instancePositionName({
	subscription,
	instanceId,
}: InstancePosition): string {
	return `${consumerName(subscription)}__${BROADCAST_MARKER}__${instanceId}`;
}

export function topicEntrySubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.topic.${mapped(topic.name)}`;
}

export function gapRecordSubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.gaps.${mapped(topic.name)}`;
}

/** The subject of a topic's losses, kept apart from its gap record so that recording one leaves the time of the record's last write, which a sweep reads, as it was. */
export function lossRecordSubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.losses.${mapped(topic.name)}`;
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
): SubscriptionAddress | undefined {
	const prefix = subscriptionEntriesPrefix(topic);
	if (!subject.startsWith(prefix)) return undefined;

	const [namespace, name, ...rest] = subject
		.slice(prefix.length)
		.split(".")
		.map(unmapped);
	if (namespace === undefined || name === undefined || rest.length > 0)
		return undefined;

	return addressOf({ topic, namespace, name });
}

export function subscriptionOfConsumer(
	topic: Topic,
	consumer: string,
): SubscriptionAddress | undefined {
	const [namespace, name, ...rest] = consumer.split("__").map(unmapped);
	if (namespace === undefined || name === undefined || rest.length > 0)
		return undefined;

	return addressOf({ topic, namespace, name });
}

/** The subscription a consumer of the topic's stream is a position of: its one competing consumer, or one instance's broadcast consumer. */
export function subscriptionOfPosition(
	topic: Topic,
	consumer: string,
): SubscriptionAddress | undefined {
	const [namespace, name, marker, instanceId, ...rest] = consumer.split("__");
	if (marker === undefined) return subscriptionOfConsumer(topic, consumer);
	if (marker !== BROADCAST_MARKER || !isInstanceId(instanceId))
		return undefined;
	if (rest.length > 0) return undefined;

	return subscriptionOfConsumer(topic, `${namespace}__${name}`);
}

function addressOf(names: {
	readonly topic: Topic;
	readonly namespace: string;
	readonly name: string;
}): SubscriptionAddress | undefined {
	try {
		return new SubscriptionAddress(names);
	} catch (cause) {
		if (cause instanceof InvalidNameError) return undefined;

		throw cause;
	}
}

export function pullSubject({
	stream,
	consumer,
}: {
	readonly stream: string;
	readonly consumer: string;
}): string {
	return `$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`;
}
