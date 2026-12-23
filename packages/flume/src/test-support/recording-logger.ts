import { ProbeLogger } from "../probe/probe-logger";

interface Line {
	readonly level: "info" | "warn" | "error";
	readonly event: string;
	readonly fields: Record<string, unknown>;
}

export class RecordingLogger implements ProbeLogger {
	readonly lines: Line[] = [];

	info(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "info", event, fields });
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "warn", event, fields });
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "error", event, fields });
	}
}
