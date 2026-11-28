import { validateAddressPart } from "../domain/address-part";

export interface EndpointFence {
	readonly endpoints: readonly string[];
	readonly receipt: string;
}

export function evidenceReference(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.length ||
		Buffer.byteLength(value) > 8192
	)
		throw new Error("expected a bounded durable evidence reference");
	return value;
}

export function eligibleEndpoints(
	values: readonly string[],
): readonly string[] {
	if (!Array.isArray(values) || values.length < 1 || values.length > 64)
		throw new Error("expected one through 64 eligible endpoints");
	const endpoints = [...values].sort();
	for (const endpoint of endpoints)
		validateAddressPart(endpoint, "operator.endpoint");
	if (new Set(endpoints).size !== endpoints.length)
		throw new Error("duplicate eligible endpoint");
	return Object.freeze(endpoints);
}

export function snapshotFence(value: EndpointFence): EndpointFence {
	return Object.freeze({
		receipt: evidenceReference(value.receipt),
		endpoints: eligibleEndpoints(value.endpoints),
	});
}
