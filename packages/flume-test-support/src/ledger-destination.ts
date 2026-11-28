export interface LedgerDestination {
	readonly topic: string;
	readonly subscription: string;
	readonly instanceId?: string;
}

export function destinationId({
	topic,
	subscription,
	instanceId,
}: LedgerDestination): string {
	return JSON.stringify([topic, subscription, instanceId]);
}

export function destinationLabel({
	topic,
	subscription,
	instanceId,
}: LedgerDestination): string {
	const scope = `${JSON.stringify(subscription)} on ${JSON.stringify(topic)}`;
	return instanceId === undefined
		? scope
		: `${scope} at instance ${JSON.stringify(instanceId)}`;
}
