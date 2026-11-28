import { requireMatch } from "./nats-topology-profile";

export function evidenceObject(
	value: unknown,
	field: string,
): asserts value is Record<string, unknown> {
	requireMatch(
		typeof value === "object" &&
			value !== null &&
			(Object.getPrototypeOf(value) === Object.prototype ||
				Object.getPrototypeOf(value) === null) &&
			Object.values(Object.getOwnPropertyDescriptors(value)).every(
				(property) => "value" in property,
			),
		field,
	);
}

export function isCreationTime(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)
	)
		return false;
	const millis = Date.parse(value);
	return (
		Number.isFinite(millis) &&
		new Date(millis).toISOString().slice(0, 19) === value.slice(0, 19)
	);
}

function isDigest(value: unknown): value is string {
	// A 32-byte SHA-256 digest uses 43 unpadded base64url characters.
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)
	);
}

export function readWitnessRecord(
	text: string | undefined,
	committed: boolean,
) {
	let value: unknown;
	try {
		if (text !== undefined) value = JSON.parse(text);
	} catch {
		// Invalid JSON and an invalid shape both leave the evidence unverified.
	}
	const field = "witness.history";
	evidenceObject(value, field);
	const { principal, issuance, identity, claimCreated } = value;
	requireMatch(
		Object.keys(value).length === 4 &&
			isDigest(principal) &&
			isDigest(issuance) &&
			isDigest(identity) &&
			(claimCreated === null || isCreationTime(claimCreated)) &&
			committed === (claimCreated !== null),
		field,
	);
	return { principal, issuance, identity, claimCreated };
}
