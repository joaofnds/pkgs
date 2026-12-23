import { TopicSettings } from "../domain/topic-entry";

export interface SubscriptionTerms {
	readonly leaseMs: number;
	readonly maxAttempts: number;
}

export interface GoverningSettings {
	readonly terms: SubscriptionTerms;
	readonly retention: TopicSettings;
}

export interface RecordedSettings {
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
