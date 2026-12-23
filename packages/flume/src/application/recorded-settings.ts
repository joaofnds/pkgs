import { TopicSettings } from "../domain/topology-entry";

/** The flume-enforced settings of a subscription, as its record entry holds them. */
export interface SubscriptionTerms {
	readonly leaseMs: number;
	readonly maxAttempts: number;
}

/** What the record holds for the subscriptions and topics it was read for, by key. */
export interface RecordedSettings {
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
