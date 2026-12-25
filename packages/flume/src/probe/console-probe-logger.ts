import { Clock } from "../ports/clock";
import { ProbeLogger } from "./probe-logger";

export type ConsoleSink = Pick<Console, "info" | "warn" | "error">;

export class ConsoleProbeLogger implements ProbeLogger {
	constructor(
		private readonly sink: ConsoleSink,
		private readonly clock: Pick<Clock, "now">,
	) {}

	info(event: string, fields: Record<string, unknown>): void {
		this.sink.info(this.line("info", event, fields));
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.sink.warn(this.line("warn", event, fields));
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.sink.error(this.line("error", event, fields));
	}

	private line(
		level: keyof ConsoleSink,
		event: string,
		fields: Record<string, unknown>,
	): string {
		const time = this.clock.now().toISOString();

		return JSON.stringify({ level, time, event, ...fields });
	}
}
