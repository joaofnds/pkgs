import { DeliveryMode } from "../domain/delivery-mode";
import { TopologyEntry } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { RedrivenEntries } from "../ports/parking-store";
import { StoredEntry, TopologyEntryAddress } from "../ports/topology-store";
import { ParkingRejectedError } from "./parking-rejected-error";

/** Throws `ParkingRejectedError` unless the entries hold the subscription active, competing and readable. */
export function admitParking({ topic, subscription }: RedrivenEntries): void {
	active(topic, "topic");
	const sub = active(subscription, "subscription");
	if (
		"delivery" in sub.settings &&
		sub.settings.delivery === DeliveryMode.Broadcast
	)
		throw new ParkingRejectedError("broadcast");
}

function active(
	stored: StoredEntry,
	kind: TopologyEntryAddress["kind"],
): TopologyEntry {
	if (stored.kind === "absent") throw new ParkingRejectedError("not-declared");

	const entry = decoded(stored.bytes, kind);
	if (entry.state === "retired") throw new ParkingRejectedError("retired");

	return entry;
}

function decoded(
	bytes: Uint8Array,
	kind: TopologyEntryAddress["kind"],
): TopologyEntry {
	try {
		return TopologyEntry.decode(bytes, kind);
	} catch (error) {
		if (error instanceof UnreadableRecordEntryError)
			throw new ParkingRejectedError(error.reason, error);

		throw error;
	}
}
