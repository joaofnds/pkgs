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

export function settingsOf(entry: RecordEntry): unknown {
	return entry.kind === "present" ? entry.settings : entry;
}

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

export interface EntryChange {
	readonly fields?: Readonly<Record<string, unknown>>;
	readonly settings?: Readonly<Record<string, unknown>>;
	readonly without?: string;
}

export function changedRecordEntry(bytes: Bytes, change: EntryChange): Bytes {
	const text = new TextDecoder().decode(bytes);
	const stored = jsonObject(JSON.parse(text), text);
	const changed: Record<string, unknown> = {
		...stored,
		...change.fields,
		settings: { ...jsonObject(stored.settings, text), ...change.settings },
	};

	if (change.without !== undefined) delete changed[change.without];

	return new TextEncoder().encode(JSON.stringify(changed));
}

function jsonObject(value: unknown, text: string): Record<string, unknown> {
	if (typeof value === "object" && value !== null && !Array.isArray(value))
		return { ...value };

	throw new ContractViolationError({
		claim: "a stored record entry and its settings are JSON objects",
		actual: text,
		expected: "a JSON object",
	});
}
