import { DeliveryMode } from "@joaofnds/flume";

export interface LedgerDestination {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly instanceId?: string;
}

export function destinationId({
	topic,
	namespace,
	subscription,
	instanceId,
}: LedgerDestination): string {
	return JSON.stringify([topic, namespace, subscription, instanceId]);
}

export function destinationLabel({
	topic,
	namespace,
	subscription,
	instanceId,
}: LedgerDestination): string {
	const owner = `${JSON.stringify(subscription)} on ${JSON.stringify(topic)} in ${JSON.stringify(namespace)}`;
	return instanceId === undefined
		? owner
		: `${owner} at instance ${JSON.stringify(instanceId)}`;
}

/** The destination a delivery to `instanceId` counts for: that instance's own on a broadcast subscription, and the one every instance shares otherwise. */
export function destinationOn(
	{ topic, namespace, subscription }: LedgerDestination,
	{
		delivery,
		instanceId,
	}: {
		readonly delivery: DeliveryMode | undefined;
		readonly instanceId: string;
	},
): LedgerDestination {
	if (delivery !== DeliveryMode.Broadcast)
		return { topic, namespace, subscription };

	return { topic, namespace, subscription, instanceId };
}
