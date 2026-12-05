import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress } from "../ports/topology-store";

export type EntrySource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export interface UnreadEntry {
	readonly address: TopologyEntryAddress;
	readonly source: EntrySource;
	readonly cause: unknown;
}

export interface TopologyObservation {
	readonly drift: readonly TopologyDriftObservation[];
	readonly unread: readonly UnreadEntry[];
	readonly leases: ReadonlyMap<string, number>;
	readonly ages: ReadonlyMap<string, number>;
}
