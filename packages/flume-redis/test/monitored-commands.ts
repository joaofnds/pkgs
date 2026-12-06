import { createClient } from "redis";

export interface MonitoredCommand {
	readonly atMs: number;
	readonly connection: string;
	readonly args: readonly string[];
}

const MONITOR_LINE = /^(\d+)\.(\d+) \[\d+ (\S+)\] (.*)$/;
const MONITOR_ARG = /"((?:[^"\\]|\\.)*)"/g;

function parseMonitorLine(
	line: string,
	names: ReadonlyMap<string, string>,
): MonitoredCommand {
	const match = MONITOR_LINE.exec(line);
	if (match === null) throw new Error(`not a MONITOR line: ${line}`);

	const [, seconds = "", micros = "", addr = "", rest = ""] = match;
	return {
		atMs: Number(seconds) * 1000 + Number(micros) / 1000,
		connection: names.get(addr) ?? "",
		args: [...rest.matchAll(MONITOR_ARG)].map(([, arg = ""]) => arg),
	};
}

/** The commands the server ran while `act` ran, each named by the connection that sent it. */
export async function monitored(
	inspector: ReturnType<typeof createClient>,
	act: () => Promise<void>,
): Promise<MonitoredCommand[]> {
	const monitor = inspector.duplicate();
	await monitor.connect();
	const lines: string[] = [];
	const barrier = `barrier-${crypto.randomUUID()}`;
	const reachedBarrier = Promise.withResolvers<void>();
	await monitor.monitor((line) => {
		lines.push(line);
		if (line.includes(barrier)) reachedBarrier.resolve();
	});

	try {
		await act();
		await inspector.echo(barrier);
		await reachedBarrier.promise;
		const clients = await inspector.clientList();
		const names = new Map(clients.map(({ addr, name }) => [addr, name]));
		return lines.map((line) => parseMonitorLine(line, names));
	} finally {
		monitor.destroy();
	}
}
