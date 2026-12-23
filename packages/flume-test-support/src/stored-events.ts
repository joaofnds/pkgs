export interface StoredEvent {
	readonly topic: string;
	readonly eventId: string;
}

export interface StoredEvents {
	has(event: StoredEvent): Promise<boolean>;
}
