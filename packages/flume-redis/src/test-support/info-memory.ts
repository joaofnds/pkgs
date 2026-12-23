export function infoMemory({
	used,
	max,
	policy = "noeviction",
	loading = 0,
}: {
	readonly used: number;
	readonly max: number;
	readonly policy?: string;
	readonly loading?: number;
}): string {
	return [
		"# Memory",
		`used_memory:${used}`,
		`maxmemory:${max}`,
		`maxmemory_policy:${policy}`,
		"",
		"# Persistence",
		`loading:${loading}`,
		"",
	].join("\r\n");
}
