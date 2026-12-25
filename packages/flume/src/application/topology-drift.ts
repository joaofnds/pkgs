import {
	EntrySettings,
	OwnedSettings,
	SettingDifference,
	TopologyEntry,
} from "../domain/topology-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { BrokerResource, TopologyEntryAddress } from "../ports/topology-store";
import { sourceOf } from "./entry-source";

interface ComparedEntry<S extends EntrySettings> {
	readonly address: TopologyEntryAddress;
	readonly recorded?: TopologyEntry<S>;
	readonly declared: OwnedSettings<S>;
}

export function driftFrom<S extends EntrySettings>(
	resource: BrokerResource,
	{ address, recorded, declared }: ComparedEntry<S>,
): readonly TopologyDriftObservation[] {
	const source = sourceOf(address);
	const recordDrift = recorded?.differencesFrom(declared) ?? [];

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
