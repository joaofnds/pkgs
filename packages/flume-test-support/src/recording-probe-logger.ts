import { ProbeLogger } from "@joaofnds/flume";

interface LoggedLine {
	readonly level: "info" | "warn" | "error";
	readonly event: string;
	readonly fields: Record<string, unknown>;
}

export class RecordingProbeLogger implements ProbeLogger {
	private readonly logged: LoggedLine[] = [];

	get lines(): readonly LoggedLine[] {
		return this.logged;
	}

	info(event: string, fields: Record<string, unknown>): void {
		this.logged.push({ level: "info", event, fields });
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.logged.push({ level: "warn", event, fields });
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.logged.push({ level: "error", event, fields });
	}

	reset(): void {
		this.logged.length = 0;
	}
}
