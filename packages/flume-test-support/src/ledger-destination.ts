export interface LedgerDestination {
	readonly topic: string;
	readonly namespace?: string;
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
	const scope = `${JSON.stringify(subscription)} on ${JSON.stringify(topic)}`;
	const owner =
		namespace === undefined
			? scope
			: `${scope} in ${JSON.stringify(namespace)}`;
	return instanceId === undefined
		? owner
		: `${owner} at instance ${JSON.stringify(instanceId)}`;
}
