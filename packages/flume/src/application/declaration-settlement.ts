import { TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { TopologyDriftObservation } from "../ports/probe";
import { LostResources } from "../ports/retention-sweep";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { GoverningSettings, SubscriptionTerms } from "./recorded-settings";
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

export interface PositionRefused {
	readonly kind: "position-refused";
	readonly cause: TopologyWriteRefusedError;
}

export interface Waiting {
	readonly kind: "waiting";
}

export type TopicSettlement = DeclaredTopic | EndedEntry;

export type PositionSettlement =
	DeclaredPosition | EndedEntry | PositionRefused;

export type SubscriptionSettlement =
	ReadySubscription | EndedEntry | PositionRefused | Waiting;

export const WAITING: Waiting = Object.freeze({ kind: "waiting" });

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

export async function endingUnreadable<T>(
	settle: () => Promise<T>,
): Promise<T | EndedEntry> {
	try {
		return await settle();
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError)
			return { kind: "ended", reason: cause.reason };

		throw cause;
	}
}
