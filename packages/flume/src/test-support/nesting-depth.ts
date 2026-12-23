export function nestingDepth(value: unknown): number {
	let depth = 0;
	let level = value;

	while (Array.isArray(level)) {
		depth++;
		level = level[0];
	}

	return depth;
}
