import { DeliveryMode, Subscription } from "@joaofnds/flume";
import { groupName } from "./redis-keys";

const COMPETING_CONSUMER = "competing";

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
			group: `${groupName(sub)}:b:${instanceId}`,
			consumer: instanceId,
		};

	return { group: groupName(sub), consumer: COMPETING_CONSUMER };
}
