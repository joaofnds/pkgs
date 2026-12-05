import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";

export type TopologyEndReason =
	| "lost"
	| "retired"
	| "not-declared"
	| "invalid-record"
	| "unsupported-record-version";

export interface TopicEnd {
	readonly topic: Topic;
	readonly reason: TopologyEndReason;
}

export interface TopologyEnd {
	readonly subscription: Subscription;
	readonly reason: TopologyEndReason;
}
