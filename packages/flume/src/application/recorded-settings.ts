import { TopicSettings } from "../domain/topic-entry";

export interface SubscriptionTerms {
	readonly leaseMs: number;
	readonly maxAttempts: number;
}

export interface RecordedSettings {
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
