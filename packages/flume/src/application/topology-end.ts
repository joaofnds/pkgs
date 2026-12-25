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

export type SubscriptionEnding =
	| { readonly reason: "lost"; readonly lost: LostResources }
	| { readonly reason: Exclude<TopologyEndReason, "lost"> };

export type TopologyEnd = SubscriptionEnding & {
	readonly subscription: Subscription;
};

export function endOf(
	subscription: Subscription,
	ending: SubscriptionEnding,
): TopologyEnd {
	if (ending.reason === "lost") {
		return { subscription, reason: ending.reason, lost: ending.lost };
	}

	return { subscription, reason: ending.reason };
}
