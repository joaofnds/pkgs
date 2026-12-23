import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress } from "../ports/topology-store";
import { EntrySource } from "./entry-source";
import { RecordedSettings } from "./recorded-settings";

export interface UnreadEntry {
	readonly address: TopologyEntryAddress;
	readonly source: EntrySource;
	readonly cause: unknown;
}

export interface TopologyObservation extends RecordedSettings {
	readonly drift: readonly TopologyDriftObservation[];
	readonly unread: readonly UnreadEntry[];
	/** The entries it read as retired. */
	readonly retired: readonly TopologyEntryAddress[];
}
