import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { LostResources } from "../ports/retention-sweep";

export type TopologyEndReason =
	| "lost"
	| "retired"
	| "not-declared"
	| "invalid-record"
	| "unsupported-record-version";

export const END_MEANING: Readonly<Record<TopologyEndReason, string>> = {
	lost: "is gone from the server",
	retired: "was retired",
	"not-declared": "was never declared",
	"invalid-record": "has a damaged record entry",
	"unsupported-record-version":
		"has a record entry that a newer version of flume wrote",
};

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
