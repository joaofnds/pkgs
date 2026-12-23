export interface StoredEntry {
	readonly declaredAt: number;
	readonly state: string;
	readonly [field: string]: unknown;
}

function isStoredEntry(value: unknown): value is StoredEntry {
	return (
		typeof value === "object" &&
		value !== null &&
		"declaredAt" in value &&
		typeof value.declaredAt === "number" &&
		"state" in value &&
		typeof value.state === "string"
	);
}

export function storedEntry(text: string): StoredEntry {
	const value: unknown = JSON.parse(text);
	if (!isStoredEntry(value)) throw new Error(`not a record entry: ${text}`);

	return value;
}
