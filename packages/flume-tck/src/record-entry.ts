import { Bytes } from "@joaofnds/flume";
import { StoredEntry } from "@joaofnds/flume/adapter";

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
	const { owner, declaredAt, state, settings } = jsonObject(
		JSON.parse(text),
		text,
	);
	if (
		typeof owner !== "string" ||
		typeof declaredAt !== "number" ||
		typeof state !== "string"
	) {
		throw new ContractViolationError({
			claim:
				"a stored record entry carries its owner, first-declared time and state",
			actual: text,
			expected: "a string owner, a number declaredAt and a string state",
		});
	}

	return {
		kind: "present",
		owner,
		declaredAt,
		state,
		settings: jsonObject(settings, text),
	};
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
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return { ...value };
	}

	throw new ContractViolationError({
		claim: "a stored record entry and its settings are JSON objects",
		actual: text,
		expected: "a JSON object",
	});
}
