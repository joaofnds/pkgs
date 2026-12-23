import {
	DeliveryMode,
	InstancePosition,
	isInstanceId,
	Subscription,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";
import { groupName, subscriptionOfGroup } from "./redis-keys";

const COMPETING_CONSUMER = "competing";
const BROADCAST_MARKER = "b";

/** The group a subscription reads in this instance and the consumer it reads as. */
export interface RedisPosition {
	readonly group: string;
	readonly consumer: string;
}

export function positionOf(
	sub: Subscription,
	instanceId: string,
): RedisPosition {
	if (sub.delivery === DeliveryMode.Broadcast)
		return {
			group: instancePositionGroup({ subscription: sub, instanceId }),
			consumer: instanceId,
		};

	return { group: groupName(sub), consumer: COMPETING_CONSUMER };
}

/** The group of one instance's broadcast position, which that instance reads as a consumer named after itself. */
export function instancePositionGroup({
	subscription,
	instanceId,
}: InstancePosition): string {
	return `${groupName(subscription)}:${BROADCAST_MARKER}:${instanceId}`;
}

/** The instance position a broadcast group of the topic's stream names, and undefined for any other group. */
export function instancePositionOfGroup(
	topic: Topic,
	group: string,
): InstancePosition | undefined {
	const [namespace, name, marker, instanceId, ...rest] = group.split(":");
	if (marker !== BROADCAST_MARKER || !isInstanceId(instanceId))
		return undefined;

	if (rest.length > 0) return undefined;

	const subscription = subscriptionOfGroup(topic, `${namespace}:${name}`);

	return subscription === undefined ? undefined : { subscription, instanceId };
}

/** The subscription a group of the topic's stream is a position of: its one competing group, or one instance's broadcast group. */
export function subscriptionOfPosition(
	topic: Topic,
	group: string,
): SubscriptionAddress | undefined {
	return (
		subscriptionOfGroup(topic, group) ??
		instancePositionOfGroup(topic, group)?.subscription
	);
}
