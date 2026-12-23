import { ConsoleSink } from "../probe/console-probe-logger";

export class RecordingConsole implements ConsoleSink {
	readonly lines: [keyof ConsoleSink, string][] = [];

	info(line: string): void {
		this.lines.push(["info", line]);
	}

	warn(line: string): void {
		this.lines.push(["warn", line]);
	}

	error(line: string): void {
		this.lines.push(["error", line]);
	}
}
