import { TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { TopologyDriftObservation } from "../ports/probe";
import { GoverningSettings, SubscriptionTerms } from "./recorded-settings";
import { SubscriptionWaiting } from "./subscription-wait";
import { EntryEnding } from "./topology-end";

export interface DeclaredEntry {
	readonly kind: "declared";
	readonly drift: readonly TopologyDriftObservation[];
}

export interface DeclaredTopic extends DeclaredEntry {
	readonly settings: TopicSettings;
}

export interface DeclaredPosition extends DeclaredEntry {
	readonly terms: SubscriptionTerms;
}

export interface ReadySubscription extends DeclaredEntry {
	readonly settings: GoverningSettings;
}

export interface EndedEntry {
	readonly kind: "ended";
	readonly ending: EntryEnding;
}

export interface WaitingEntry {
	readonly kind: "waiting";
	readonly state: SubscriptionWaiting;
}

export type TopicOutcome = DeclaredTopic | EndedEntry;

export type PositionOutcome = DeclaredPosition | EndedEntry | WaitingEntry;

export type SubscriptionOutcome = ReadySubscription | EndedEntry | WaitingEntry;

export const RETIRED = Object.freeze(ended({ reason: "retired" }));

export const NOT_DECLARED = Object.freeze(ended({ reason: "not-declared" }));

export const LOST = Object.freeze(
	ended({ reason: "lost", lost: ["messages"] }),
);

export function ended(ending: EntryEnding): EndedEntry {
	return { kind: "ended", ending };
}

export function waiting(state: SubscriptionWaiting): WaitingEntry {
	return { kind: "waiting", state };
}

export async function endedIfUnreadable<T>(
	work: () => Promise<T>,
): Promise<T | EndedEntry> {
	try {
		return await work();
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) {
			return ended({ reason: cause.reason, cause });
		}

		throw cause;
	}
}
