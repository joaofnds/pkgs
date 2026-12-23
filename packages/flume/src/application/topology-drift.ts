import { SettingDifference } from "../domain/topology-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { BrokerResource } from "../ports/topology-store";
import { EntrySource } from "./entry-source";

/** How the broker's resource and the record's entry each differ from what the instance declares. */
export function driftFrom(
	resource: BrokerResource,
	recordDrift: readonly SettingDifference[],
	source: EntrySource,
): readonly TopologyDriftObservation[] {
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
