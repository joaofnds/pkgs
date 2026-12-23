import { MonitoredCommand } from "../monitored-commands";

/**
 * Each claim of the trim key a full trim followed on the same connection,
 * which is a claim the server granted.
 */
export function claimsThatTrimmed(
	commands: readonly MonitoredCommand[],
	{ key, stream }: { readonly key: string; readonly stream: string },
): MonitoredCommand[] {
	const lastClaim = new Map<string, MonitoredCommand>();
	const granted: MonitoredCommand[] = [];

	for (const command of commands) {
		const [name, target] = command.args;
		if (name === "SET" && target === key)
			lastClaim.set(command.connection, command);
		const trims =
			name === "XTRIM" && target === stream && !command.args.includes("~");
		const claim = lastClaim.get(command.connection);
		if (!trims || claim === undefined) continue;

		granted.push(claim);
		lastClaim.delete(command.connection);
	}

	return granted;
}
