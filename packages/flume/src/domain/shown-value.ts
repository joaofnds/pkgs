const MAX_SHOWN_LENGTH = 64;

export function shownValue(value: unknown): string {
	if (value === undefined) return "undefined";

	if (typeof value !== "string") return `a value of type ${typeof value}`;

	if (value.length <= MAX_SHOWN_LENGTH) return JSON.stringify(value);

	const start = value.slice(0, MAX_SHOWN_LENGTH);

	return `${JSON.stringify(`${start}…`)} (${value.length} characters)`;
}
