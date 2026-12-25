import { DeliveryMode, InvalidNameError, Topic } from "@joaofnds/flume";
import {
	InstancePosition,
	isInstanceId,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

export const TOPOLOGY_STREAM = "flume_topology";
const BROADCAST_MARKER = "b";

function tokenOf(name: string): string {
	return name.replaceAll(".", "_");
}

function nameOf(token: string): string {
	return token.replaceAll("_", ".");
}

function tokensOf({ topic, namespace, name }: SubscriptionAddress): string {
	return [topic.name, namespace, name].map(tokenOf).join(".");
}

export function topicStreamName(topic: Topic): string {
	return `flume__${tokenOf(topic.name)}`;
}

export function topicSubject(topic: Topic): string {
	return `flume.t.${tokenOf(topic.name)}`;
}

export function parkingStreamName(topic: Topic): string {
	return `${topicStreamName(topic)}__park`;
}

export function parkingSubjects(topic: Topic): string {
	return `flume.p.${tokenOf(topic.name)}.>`;
}

export function parkingSubject(sub: SubscriptionAddress): string {
	return `flume.p.${tokensOf(sub)}`;
}

export function redriveStreamName(topic: Topic): string {
	return `${topicStreamName(topic)}__redrive`;
}

export function redriveSubjects(topic: Topic): string {
	return `flume.r.${tokenOf(topic.name)}.>`;
}

export function redriveSubject(sub: SubscriptionAddress): string {
	return `flume.r.${tokensOf(sub)}`;
}

export interface StoredMessage {
	readonly stream: string;
	readonly sequence: number;
	readonly storedAtServerMs: number;
}

export function parkMessageId(
	subscription: SubscriptionAddress,
	source: StoredMessage,
): string {
	return `park:${subscription.namespace}:${subscription.name}:${source.stream}@${source.storedAtServerMs}:${source.sequence}`;
}

export function redriveMessageId(source: StoredMessage): string {
	return `redrive:${source.stream}@${source.storedAtServerMs}:${source.sequence}`;
}

export function consumerName(sub: SubscriptionAddress): string {
	return `${tokenOf(sub.namespace)}__${tokenOf(sub.name)}`;
}

export function positionName(sub: Subscription, instanceId: string): string {
	if (sub.delivery === DeliveryMode.Broadcast) {
		return instancePositionName({ subscription: sub, instanceId });
	}

	return consumerName(sub);
}

export function instancePositionName({
	subscription,
	instanceId,
}: InstancePosition): string {
	return `${consumerName(subscription)}__${BROADCAST_MARKER}__${instanceId}`;
}

export function topicEntrySubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.topic.${tokenOf(topic.name)}`;
}

export function gapRecordSubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.gaps.${tokenOf(topic.name)}`;
}

export function lossRecordSubject(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.losses.${tokenOf(topic.name)}`;
}

export function subscriptionEntrySubject(sub: SubscriptionAddress): string {
	return `${TOPOLOGY_STREAM}.sub.${tokensOf(sub)}`;
}

function subscriptionEntriesPrefix(topic: Topic): string {
	return `${TOPOLOGY_STREAM}.sub.${tokenOf(topic.name)}.`;
}

export function subscriptionEntriesFilter(topic: Topic): string {
	return `${subscriptionEntriesPrefix(topic)}>`;
}

export function maybeSubscriptionOfEntrySubject(
	topic: Topic,
	subject: string,
): SubscriptionAddress | undefined {
	const prefix = subscriptionEntriesPrefix(topic);
	return maybeSubscriptionNamed(topic, subject.slice(prefix.length).split("."));
}

export function maybeSubscriptionOfConsumer(
	topic: Topic,
	consumer: string,
): SubscriptionAddress | undefined {
	return maybeSubscriptionNamed(topic, consumer.split("__"));
}

export function maybeSubscriptionOfPosition(
	topic: Topic,
	consumer: string,
): SubscriptionAddress | undefined {
	const tokens = consumer.split("__");
	const subscription = tokens.slice(0, 2);
	const instance = tokens.slice(2);

	return maybeSubscriptionNamed(
		topic,
		namesInstance(instance) ? subscription : tokens,
	);
}

function namesInstance([
	marker,
	instanceId,
	...rest
]: readonly string[]): boolean {
	return (
		marker === BROADCAST_MARKER && isInstanceId(instanceId) && rest.length === 0
	);
}

function maybeSubscriptionNamed(
	topic: Topic,
	tokens: readonly string[],
): SubscriptionAddress | undefined {
	const [namespace, name, ...rest] = tokens.map(nameOf);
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

export function pullSubject({
	stream,
	consumer,
}: {
	readonly stream: string;
	readonly consumer: string;
}): string {
	return `$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`;
}
