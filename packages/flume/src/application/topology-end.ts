import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { LostResources } from "../ports/retention-sweep";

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

/** Why a subscription ended, and what it lost when it ended as lost. */
export type SubscriptionEnding =
	| { readonly reason: "lost"; readonly lost: LostResources }
	| { readonly reason: Exclude<TopologyEndReason, "lost"> };

export type TopologyEnd = SubscriptionEnding & {
	readonly subscription: Subscription;
};
