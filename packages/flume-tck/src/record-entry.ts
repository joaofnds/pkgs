import { Bytes, StoredEntry } from "@joaofnds/flume";
import { ContractViolationError } from "./contract-violation-error";

export interface PresentRecordEntry {
	readonly kind: "present";
	readonly owner: string;
	readonly declaredAt: number;
	readonly state: string;
	readonly settings: object;
}

export type RecordEntry = { readonly kind: "absent" } | PresentRecordEntry;

export function readRecordEntry(stored: StoredEntry): RecordEntry {
	if (stored.kind === "absent") return { kind: "absent" };

	return readPresentRecordEntry(stored.bytes);
}

export function readPresentRecordEntry(bytes: Bytes): PresentRecordEntry {
	const text = new TextDecoder().decode(bytes);
	const value: unknown = JSON.parse(text);
	if (
		typeof value === "object" &&
		value !== null &&
		"owner" in value &&
		typeof value.owner === "string" &&
		"declaredAt" in value &&
		typeof value.declaredAt === "number" &&
		"state" in value &&
		typeof value.state === "string" &&
		"settings" in value &&
		typeof value.settings === "object" &&
		value.settings !== null
	)
		return {
			kind: "present",
			owner: value.owner,
			declaredAt: value.declaredAt,
			state: value.state,
			settings: value.settings,
		};

	throw new ContractViolationError({
		claim:
			"a stored record entry carries its owner, first-declared time, state and settings",
		actual: text,
		expected: "a JSON object with owner, declaredAt, state and settings",
	});
}
