import { RecordEntry } from "../record-entry";

export function ownershipOf(
	entry: RecordEntry,
	declared: { readonly from: number; readonly to: number },
): unknown {
	if (entry.kind === "absent") return entry;

	return {
		owner: entry.owner,
		state: entry.state,
		declaredDuringStart:
			entry.declaredAt >= declared.from && entry.declaredAt <= declared.to,
	};
}
