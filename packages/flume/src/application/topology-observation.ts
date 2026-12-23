import { TopicSettings } from "../domain/topology-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress } from "../ports/topology-store";
import { EntrySource } from "./entry-source";
import { SubscriptionTerms } from "./governing-terms";

export interface UnreadEntry {
	readonly address: TopologyEntryAddress;
	readonly source: EntrySource;
	readonly cause: unknown;
}

export interface TopologyObservation {
	readonly drift: readonly TopologyDriftObservation[];
	readonly unread: readonly UnreadEntry[];
	/** The entries it read as retired. */
	readonly retired: readonly TopologyEntryAddress[];
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
