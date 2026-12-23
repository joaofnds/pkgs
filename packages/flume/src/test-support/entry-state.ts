export function entryState(entry: unknown): unknown {
	return entry === undefined ? undefined : Object(entry).state;
}
