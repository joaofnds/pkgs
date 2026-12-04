import { StoredEntry } from "@joaofnds/flume";
import { ContractViolationError } from "./contract-violation-error";

export type RecordEntry =
	| { readonly kind: "absent" }
	| {
			readonly kind: "present";
			readonly owner: string;
			readonly declaredAt: number;
			readonly state: string;
	  };

export function readRecordEntry(stored: StoredEntry): RecordEntry {
	if (stored.kind === "absent") return { kind: "absent" };

	const text = new TextDecoder().decode(stored.bytes);
	const value: unknown = JSON.parse(text);
	if (
		typeof value === "object" &&
		value !== null &&
		"owner" in value &&
		typeof value.owner === "string" &&
		"declaredAt" in value &&
		typeof value.declaredAt === "number" &&
		"state" in value &&
		typeof value.state === "string"
	)
		return {
			kind: "present",
			owner: value.owner,
			declaredAt: value.declaredAt,
			state: value.state,
		};

	throw new ContractViolationError({
		claim:
			"a stored record entry carries its owner, first-declared time and state",
		actual: text,
		expected: "a JSON object with owner, declaredAt and state",
	});
}
