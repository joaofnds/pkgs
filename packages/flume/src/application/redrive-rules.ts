import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { TopologyEntry } from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import {
	ParkedEntry,
	RedriveChoice,
	RedrivenEntries,
	RedriveRules,
} from "../ports/parking-store";
import { StoredEntry, TopologyEntryAddress } from "../ports/topology-store";
import { parkedMessage } from "./parked-message";
import { ParkingRejectedError } from "./parking-rejected-error";

/** Moves a subscription's parked originals while its entries hold it active, and keeps back what cannot run again. */
export const redriveRules: RedriveRules = {
	admit({ topic, subscription }: RedrivenEntries): void {
		active(topic, "topic");
		const sub = active(subscription, "subscription");
		if (
			"delivery" in sub.settings &&
			sub.settings.delivery === DeliveryMode.Broadcast
		)
			throw new ParkingRejectedError("broadcast");
	},

	choose(entry: ParkedEntry): RedriveChoice {
		const message = parkedMessage(entry);
		if (message.kind === "undecodable" || message.cause === "invalid-envelope")
			return { kind: "skip" };

		return { kind: "move", envelope: message.body };
	},
};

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
		if (error instanceof InvalidRecordEntryError)
			throw new ParkingRejectedError("invalid-record", error);
		if (error instanceof UnsupportedRecordVersionError)
			throw new ParkingRejectedError("unsupported-record-version", error);

		throw error;
	}
}
