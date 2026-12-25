import { MonitoredCommand } from "../monitored-commands";

export function connectionsWatchingTwice(
	commands: readonly MonitoredCommand[],
): string[] {
	const watching = new Set<string>();
	const twice = new Set<string>();

	for (const { connection, args } of commands) {
		const command = args[0]?.toUpperCase();
		if (command === "WATCH" && watching.has(connection)) twice.add(connection);
		if (command === "WATCH") watching.add(connection);
		if (command === "EXEC" || command === "UNWATCH") {
			watching.delete(connection);
		}
	}

	return Array.from(twice);
}
