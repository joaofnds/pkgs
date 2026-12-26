import { DeliveryMode, Topic } from "@joaofnds/flume";
import {
	InstancePosition,
	isInstanceId,
	Subscription,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

import { groupName, maybeSubscriptionOfGroup } from "./redis-keys";

const COMPETING_CONSUMER = "competing";
const BROADCAST_MARKER = "b";

export interface RedisPosition {
	readonly group: string;
	readonly consumer: string;
}

export function positionOf(
	sub: Subscription,
	instanceId: string,
): RedisPosition {
	if (sub.delivery === DeliveryMode.Broadcast) {
		return {
			group: instancePositionGroup({ subscription: sub, instanceId }),
			consumer: instanceId,
		};
	}

	return { group: groupName(sub), consumer: COMPETING_CONSUMER };
}

export function instancePositionGroup({
	subscription,
	instanceId,
}: InstancePosition): string {
	return `${groupName(subscription)}:${BROADCAST_MARKER}:${instanceId}`;
}

export function maybeInstancePositionOfGroup(
	topic: Topic,
	group: string,
): InstancePosition | undefined {
	const [namespace, name, marker, instanceId, ...rest] = group.split(":");
	if (marker !== BROADCAST_MARKER || !isInstanceId(instanceId)) {
		return undefined;
	}

	if (rest.length > 0) return undefined;

	const subscription = maybeSubscriptionOfGroup(
		topic,
		groupName({ namespace, name }),
	);

	return subscription === undefined ? undefined : { subscription, instanceId };
}

export function maybeSubscriptionOfPosition(
	topic: Topic,
	group: string,
): SubscriptionAddress | undefined {
	return (
		maybeSubscriptionOfGroup(topic, group) ??
		maybeInstancePositionOfGroup(topic, group)?.subscription
	);
}
