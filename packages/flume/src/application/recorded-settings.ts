import { TopicSettings } from "../domain/topic-entry";

export interface SubscriptionTerms {
	readonly leaseMs: number;
	readonly maxAttempts: number;
}

export interface GoverningSettings {
	readonly terms: SubscriptionTerms;
	readonly topic: TopicSettings;
}

export interface RecordedSettings {
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly topics: ReadonlyMap<string, TopicSettings>;
}
