import {
	EntrySettings,
	SettingDifference,
	TopologyEntry,
} from "../domain/topology-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { BrokerResource, TopologyEntryAddress } from "../ports/topology-store";
import { sourceOf } from "./entry-source";

interface ComparedEntry<S extends EntrySettings> {
	readonly address: TopologyEntryAddress;
	readonly recorded?: TopologyEntry<S>;
	readonly own: TopologyEntry<S>;
}

/** How the broker's resource and the record's entry each differ from what the instance declares. */
export function driftFrom<S extends EntrySettings>(
	resource: BrokerResource,
	{ address, recorded, own }: ComparedEntry<S>,
): readonly TopologyDriftObservation[] {
	const source = sourceOf(address);
	const recordDrift = recorded?.differencesFrom(own) ?? [];

	return [...resourceDrift(resource), ...recordDrift].map((difference) =>
		Object.freeze({ ...source, ...difference }),
	);
}

function resourceDrift(resource: BrokerResource): readonly SettingDifference[] {
	if (resource.kind === "absent") return [];

	return resource.settings.filter(
		({ declared, actual }) => declared !== actual,
	);
}
