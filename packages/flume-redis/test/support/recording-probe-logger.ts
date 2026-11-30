import { ProbeLogger } from "@joaofnds/flume";

interface LoggedLine {
	readonly level: "info" | "warn" | "error";
	readonly event: string;
	readonly fields: Record<string, unknown>;
}

export class RecordingProbeLogger implements ProbeLogger {
	readonly lines: LoggedLine[] = [];

	info(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "info", event, fields });
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "warn", event, fields });
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "error", event, fields });
	}

	linesAt(level: LoggedLine["level"]): LoggedLine[] {
		return this.lines.filter((line) => line.level === level);
	}
}
