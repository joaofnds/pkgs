import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyEntry } from "../domain/topology-entry";
import { TopologyTarget } from "../domain/topology-target";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Bytes } from "../ports/codec";
import { RedrivenEntries } from "../ports/parking-store";
import { StoredEntry } from "../ports/topology-store";
import { ParkingRejectedError } from "./parking-rejected-error";

interface EntryReading<E extends TopologyEntry> {
	readonly target: TopologyTarget;
	readonly decode: (bytes: Bytes) => E;
}

export function admitParking(
	address: SubscriptionAddress,
	{ topic, subscription }: RedrivenEntries,
): void {
	const topicTarget = { topic: address.topic.name };
	active(topic, { target: topicTarget, decode: TopicEntry.decode });

	const target = { ...topicTarget, subscription: address.name };
	const entry = active(subscription, {
		target,
		decode: SubscriptionEntry.decode,
	});
	if (entry.settings.delivery === DeliveryMode.Broadcast) {
		throw new ParkingRejectedError("broadcast", target);
	}
}

function active<E extends TopologyEntry>(
	stored: StoredEntry,
	reading: EntryReading<E>,
): E {
	if (stored.kind === "absent") {
		throw new ParkingRejectedError("not-declared", reading.target);
	}

	const entry = decoded(stored.bytes, reading);
	if (entry.state === "retired") {
		throw new ParkingRejectedError("retired", reading.target);
	}

	return entry;
}

function decoded<E extends TopologyEntry>(
	bytes: Bytes,
	{ target, decode }: EntryReading<E>,
): E {
	try {
		return decode(bytes);
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) {
			throw new ParkingRejectedError(cause.reason, target, cause);
		}

		throw cause;
	}
}
