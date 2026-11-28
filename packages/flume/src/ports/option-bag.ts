import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";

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
	let keys: (string | symbol)[];
	try {
		prototype = Object.getPrototypeOf(input);
		keys = Reflect.ownKeys(input);
	} catch {
		throw new InvalidFlumeConfigurationError(path, "a readable options object");
	}
	if (prototype !== null && prototype !== Object.prototype)
		throw new InvalidFlumeConfigurationError(path, "a plain options object");

	for (const key of keys) {
		const field = typeof key === "string" ? `${path}.${key}` : path;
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
