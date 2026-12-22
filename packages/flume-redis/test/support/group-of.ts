import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { LedgerDestination } from "@joaofnds/flume-test-support";
import { groupName, topicStreamKey } from "../../src/redis-keys";
import { instancePositionGroup } from "../../src/redis-position";

export interface GroupOfDestination {
	readonly stream: string;
	readonly group: string;
}

/** The stream a destination reads and its group there, which for a broadcast destination is its own instance's. */
export function groupOf(destination: LedgerDestination): GroupOfDestination {
	const subscription = new SubscriptionAddress({
		topic: new Topic(destination.topic),
		namespace: destination.namespace,
		name: destination.subscription,
	});
	const stream = topicStreamKey(subscription.topic);
	if (destination.instanceId === undefined)
		return { stream, group: groupName(subscription) };

	return {
		stream,
		group: instancePositionGroup({
			subscription,
			instanceId: destination.instanceId,
		}),
	};
}
