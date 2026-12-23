import { TopologyEntry, TopologyEntryKind } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Bytes } from "../ports/codec";

export function readableEntry(
	bytes: Bytes,
	kind: TopologyEntryKind,
): TopologyEntry | undefined {
	try {
		return TopologyEntry.decode(bytes, kind);
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) return undefined;

		throw cause;
	}
}
