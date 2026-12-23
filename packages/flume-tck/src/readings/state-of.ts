import { RecordEntry } from "../record-entry";

export function stateOf(entry: RecordEntry): unknown {
	return entry.kind === "present" ? entry.state : entry;
}
