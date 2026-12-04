import { ProbeLogger } from "./probe-logger";

export type ConsoleSink = Pick<Console, "info" | "warn" | "error">;

export class ConsoleProbeLogger implements ProbeLogger {
	constructor(private readonly sink: ConsoleSink = console) {}

	info(event: string, fields: Record<string, unknown>): void {
		this.sink.info(JSON.stringify({ event, ...fields }));
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.sink.warn(JSON.stringify({ event, ...fields }));
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.sink.error(JSON.stringify({ event, ...fields }));
	}
}
