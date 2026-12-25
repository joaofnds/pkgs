import { MonitoredCommand } from "../monitored-commands";

export function connectionsRunning(
	commands: readonly MonitoredCommand[],
	...prefix: string[]
): string[] {
	const running = commands.filter(({ args }) =>
		prefix.every((word, i) => args[i] === word),
	);
	return Array.from(
		new Set(running.map(({ connection }) => connection)),
	).sort();
}
