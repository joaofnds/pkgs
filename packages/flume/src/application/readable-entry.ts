import { TopologyEntry } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Bytes } from "../ports/codec";
import { EntryRef } from "./entry-ref";

export function readableEntry<E extends TopologyEntry>(
	{ decode }: EntryRef<E>,
	bytes: Bytes,
): E | undefined {
	try {
		return decode(bytes);
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) return undefined;

		throw cause;
	}
}
