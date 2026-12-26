import { createClient } from "redis";

import { MonitorRecording } from "./monitor-recording";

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
		args: Array.from(rest.matchAll(MONITOR_ARG)).map(([, arg = ""]) => arg),
	};
}

function connectionName(
	names: ReadonlyMap<string, string>,
	address: string,
): string {
	const name = names.get(address);
	if (name === undefined) return "";

	return name;
}

export async function monitoredLines(
	inspector: ReturnType<typeof createClient>,
	act: () => Promise<unknown>,
): Promise<string[]> {
	const recording = new MonitorRecording(inspector);

	await recording.start();

	try {
		await act();
		return await recording.take();
	} finally {
		recording.stop();
	}
}

export async function monitored(
	inspector: ReturnType<typeof createClient>,
	act: () => Promise<unknown>,
): Promise<MonitoredCommand[]> {
	const lines = await monitoredLines(inspector, act);
	const clients = await inspector.clientList();
	const names = new Map(clients.map(({ addr, name }) => [addr, name]));

	return lines.map((line) => {
		const { atMs, address, args } = parseMonitorLine(line);
		return { atMs, connection: connectionName(names, address), args };
	});
}
