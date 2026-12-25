import { MonitoredCommand } from "../monitored-commands";

export function shortestGapMs(commands: readonly MonitoredCommand[]): number {
	const times = commands.map(({ atMs }) => atMs).sort((a, b) => a - b);
	let shortestMs = Number.POSITIVE_INFINITY;
	let previousMs = Number.NEGATIVE_INFINITY;

	for (const atMs of times) {
		shortestMs = Math.min(shortestMs, atMs - previousMs);
		previousMs = atMs;
	}

	return shortestMs;
}
