import { TopicSettings } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { TopologyDriftObservation } from "../ports/probe";
import { LostResources } from "../ports/retention-sweep";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { SubscriptionTerms } from "./recorded-settings";
import { SubscriptionEnding, TopologyEndReason } from "./topology-end";

export interface DeclaredEntry {
	readonly kind: "declared";
	readonly drift: readonly TopologyDriftObservation[];
	readonly terms?: SubscriptionTerms;
	readonly topicRetention?: TopicSettings;
}

export type EndedEntry = { readonly kind: "ended" } & SubscriptionEnding;

export interface PositionRefused {
	readonly kind: "position-refused";
	readonly cause: TopologyWriteRefusedError;
}

/** What came of declaring or verifying one topic or subscription. */
export type DeclarationSettlement =
	DeclaredEntry | EndedEntry | PositionRefused | { readonly kind: "waiting" };

export const WAITING: DeclarationSettlement = Object.freeze({
	kind: "waiting",
});

export const RETIRED: EndedEntry = Object.freeze({
	kind: "ended",
	reason: "retired",
});

export const NOT_DECLARED: EndedEntry = Object.freeze({
	kind: "ended",
	reason: "not-declared",
});

export const LOST: EndedEntry = Object.freeze(lostWith(["messages"]));

export function lostWith(lost: LostResources): EndedEntry {
	return { kind: "ended", reason: "lost", lost };
}

export function endedWith(reason: TopologyEndReason): EndedEntry {
	if (reason === "lost") return LOST;

	return { kind: "ended", reason };
}

/** Runs `settle`, and ends the topic or subscription whose record entry it cannot read. */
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
