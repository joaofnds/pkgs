import { MonitoredCommand } from "../monitored-commands";

export function shortestGapMs(commands: readonly MonitoredCommand[]): number {
	const times = commands.map(({ atMs }) => atMs).sort((a, b) => a - b);
	return Math.min(...times.slice(1).map((atMs, i) => atMs - (times[i] ?? 0)));
}
