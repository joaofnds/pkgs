export interface StoredEvent {
	readonly topic: string;
	readonly eventId: string;
}

/** Reads the broker apart from flume, to tell whether a publish whose reply was lost stored its event. */
export interface StoredEvents {
	has(event: StoredEvent): Promise<boolean>;
}
