/** One instance's broadcast position of a subscription. */
export interface BroadcastPosition {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
	readonly instanceId: string;
}

/** Reads the broker apart from flume, to tell whether an instance's broadcast position exists. */
export interface BroadcastPositions {
	has(position: BroadcastPosition): Promise<boolean>;
}
