import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

/** Snapshot recognized fields once, so validation and use see the same values. */
export function optionBag(
	input: unknown,
	path: string,
	fields: readonly string[],
): Record<string, unknown> {
	const values: Record<string, unknown> = Object.create(null);
	if (input === undefined) return values;

	if (typeof input !== "object" || input === null)
		throw new InvalidFlumeConfigurationError(path, "a plain options object");

	let prototype: unknown;
	try {
		prototype = Object.getPrototypeOf(input);
	} catch {
		throw new InvalidFlumeConfigurationError(path, "a readable options object");
	}
	if (prototype !== null && prototype !== Object.prototype)
		throw new InvalidFlumeConfigurationError(path, "a plain options object");

	let keys: (string | symbol)[];
	try {
		keys = Reflect.ownKeys(input);
	} catch {
		throw new InvalidFlumeConfigurationError(path, "readable option keys");
	}
	// JavaScript enumerates own keys in one operation. Bound subsequent validation
	// and value reads to the fixed schema, even for an oversized input.
	if (keys.length > fields.length + 1)
		throw new InvalidFlumeConfigurationError(path, "only supported options");
	for (const key of keys) {
		const field =
			typeof key === "string" && key.length <= 128 ? `${path}.${key}` : path;
		if (typeof key !== "string" || !fields.includes(key))
			throw new InvalidFlumeConfigurationError(field, "a supported option");

		try {
			values[key] = Reflect.get(input, key);
		} catch {
			throw new InvalidFlumeConfigurationError(field, "a readable option");
		}
	}
	return values;
}

export function boundedSetting(
	value: unknown,
	path: string,
	fallback: number,
	min: number,
	max: number,
	unit: string,
	integer = true,
): number {
	const result = value === undefined ? fallback : value;
	if (
		typeof result !== "number" ||
		!Number.isFinite(result) ||
		(integer && !Number.isSafeInteger(result)) ||
		result < min ||
		result > max
	)
		throw new InvalidFlumeConfigurationError(
			path,
			`${integer ? "an integer" : "a number"} between ${min} and ${max} ${unit}`,
		);
	return result;
}
