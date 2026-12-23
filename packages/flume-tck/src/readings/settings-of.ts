import { RecordEntry } from "../record-entry";

export function settingsOf(entry: RecordEntry): unknown {
	return entry.kind === "present" ? entry.settings : entry;
}
