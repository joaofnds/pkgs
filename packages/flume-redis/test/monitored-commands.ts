import { createClient } from "redis";
import { MonitorRecording } from "./monitor-recording";

/** A line `MONITOR` printed: when the command ran, the address of the connection that sent it, and its arguments. */
export interface MonitorLine {
	readonly atMs: number;
	readonly address: string;
	readonly args: readonly string[];
}

export interface MonitoredCommand {
	readonly atMs: number;
	readonly connection: string;
	readonly args: readonly string[];
}

const MONITOR_LINE = /^(\d+)\.(\d+) \[\d+ (\S+)\] (.*)$/;
const MONITOR_ARG = /"((?:[^"\\]|\\.)*)"/g;

export function parseMonitorLine(line: string): MonitorLine {
	const match = MONITOR_LINE.exec(line);
	if (match === null) throw new Error(`not a MONITOR line: ${line}`);

	const [, seconds = "", micros = "", address = "", rest = ""] = match;
	return {
		atMs: Number(seconds) * 1000 + Number(micros) / 1000,
		address,
		args: [...rest.matchAll(MONITOR_ARG)].map(([, arg = ""]) => arg),
	};
}

/** The commands the server ran while `act` ran, each named by the connection that sent it. */
export async function monitored(
	inspector: ReturnType<typeof createClient>,
	act: () => Promise<void>,
): Promise<MonitoredCommand[]> {
	const recording = new MonitorRecording(inspector);
	await recording.start();

	try {
		await act();
		const lines = await recording.take();
		const clients = await inspector.clientList();
		const names = new Map(clients.map(({ addr, name }) => [addr, name]));

		return lines.map((line) => {
			const { atMs, address, args } = parseMonitorLine(line);
			return { atMs, connection: names.get(address) ?? "", args };
		});
	} finally {
		recording.stop();
	}
}
