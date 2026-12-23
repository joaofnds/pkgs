import { jsonBytes } from "./json-bytes";

export function storedEntry(
	settings: unknown,
	fields: Record<string, unknown> = {},
): Uint8Array {
	return jsonBytes({
		version: 1,
		owner: "billing",
		declaredAt: 1,
		state: "active",
		settings,
		...fields,
	});
}
