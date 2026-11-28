import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export const DEFAULT_TOPOLOGY_GENERATION = "v2";
const MAX_ADDRESS_PART_BYTES = 128;
const encoder = new TextEncoder();

export function validateAddressPart(
	value: unknown,
	field: string,
): asserts value is string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_ADDRESS_PART_BYTES ||
		!value.isWellFormed() ||
		encoder.encode(value).byteLength > MAX_ADDRESS_PART_BYTES
	) {
		throw new InvalidFlumeConfigurationError(
			field,
			`well-formed, nonempty text of at most ${MAX_ADDRESS_PART_BYTES} UTF-8 bytes`,
		);
	}
}

export function encodeAddressPart(value: string): string {
	validateAddressPart(value, "address part");
	const bytes = encoder.encode(value);
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}
