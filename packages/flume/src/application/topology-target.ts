/** Without a `subscription`, it names the topic itself. */
export interface TopologyTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export function describeTarget({
	topic,
	subscription,
}: TopologyTarget): string {
	return subscription === undefined
		? `topic ${topic}`
		: `subscription ${subscription} on ${topic}`;
}
