import { RecordEntry } from "../record-entry";

export function ownerOf(entry: RecordEntry): unknown {
	return entry.kind === "present" ? entry.owner : entry;
}
