import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyEntry } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Bytes } from "../ports/codec";
import { RedrivenEntries } from "../ports/parking-store";
import { StoredEntry } from "../ports/topology-store";
import { ParkingRejectedError } from "./parking-rejected-error";

/** Throws `ParkingRejectedError` unless the entries hold the subscription active, competing and readable. */
export function admitParking({ topic, subscription }: RedrivenEntries): void {
	active(topic, TopicEntry.decode);

	const { settings } = active(subscription, SubscriptionEntry.decode);
	if (settings.delivery === DeliveryMode.Broadcast)
		throw new ParkingRejectedError("broadcast");
}

function active<E extends TopologyEntry>(
	stored: StoredEntry,
	decode: (bytes: Bytes) => E,
): E {
	if (stored.kind === "absent") throw new ParkingRejectedError("not-declared");

	const entry = decoded(stored.bytes, decode);
	if (entry.state === "retired") throw new ParkingRejectedError("retired");

	return entry;
}

function decoded<E extends TopologyEntry>(
	bytes: Bytes,
	decode: (bytes: Bytes) => E,
): E {
	try {
		return decode(bytes);
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError)
			throw new ParkingRejectedError(cause.reason, cause);

		throw cause;
	}
}
