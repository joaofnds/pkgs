import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { ConsumerFailureReason } from "../ports/consumer-observation";
import { LostResources } from "../ports/retention-sweep";

export type TopologyEndReason = Exclude<
	ConsumerFailureReason,
	"permission" | "failed"
>;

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

export type EntryEnding =
	| { readonly reason: "lost"; readonly lost: LostResources }
	| { readonly reason: "retired" | "not-declared" }
	| {
			readonly reason: UnreadableRecordEntryError["reason"];
			readonly cause: UnreadableRecordEntryError;
	  };

export interface SubscriptionEnd {
	readonly subscription: Subscription;
	readonly ending: EntryEnding;
}
