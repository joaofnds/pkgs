export function entryState(entry: unknown): unknown {
	if (typeof entry !== "object" || entry === null || !("state" in entry)) {
		return undefined;
	}

	return entry.state;
}
