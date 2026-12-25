import { TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { TopologyDriftObservation } from "../ports/probe";
import { LostResources } from "../ports/retention-sweep";
import { GoverningSettings, SubscriptionTerms } from "./recorded-settings";
import { SubscriptionWaiting } from "./subscription-wait";
import { SubscriptionEnding } from "./topology-end";

export interface DeclaredEntry {
	readonly kind: "declared";
	readonly drift: readonly TopologyDriftObservation[];
}

export interface DeclaredTopic extends DeclaredEntry {
	readonly retention: TopicSettings;
}

export interface DeclaredPosition extends DeclaredEntry {
	readonly terms: SubscriptionTerms;
}

export interface ReadySubscription extends DeclaredEntry {
	readonly settings: GoverningSettings;
}

export type EndedEntry = { readonly kind: "ended" } & SubscriptionEnding;

export interface WaitingEntry {
	readonly kind: "waiting";
	readonly state: SubscriptionWaiting;
}

export type TopicOutcome = DeclaredTopic | EndedEntry;

export type PositionOutcome = DeclaredPosition | EndedEntry | WaitingEntry;

export type SubscriptionOutcome = ReadySubscription | EndedEntry | WaitingEntry;

export const RETIRED: EndedEntry = Object.freeze({
	kind: "ended",
	reason: "retired",
});

export const NOT_DECLARED: EndedEntry = Object.freeze({
	kind: "ended",
	reason: "not-declared",
});

export const LOST: EndedEntry = Object.freeze(endedWithout(["messages"]));

export function endedWithout(lost: LostResources): EndedEntry {
	return { kind: "ended", reason: "lost", lost };
}

export function waiting(state: SubscriptionWaiting): WaitingEntry {
	return { kind: "waiting", state };
}

export async function endingUnreadable<T>(
	work: () => Promise<T>,
): Promise<T | EndedEntry> {
	try {
		return await work();
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) {
			return { kind: "ended", reason: cause.reason };
		}

		throw cause;
	}
}
