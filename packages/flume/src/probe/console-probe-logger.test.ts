import { describe, expect, it } from "bun:test";
import { ConsoleProbeLogger, ConsoleSink } from "./console-probe-logger";

class RecordingConsole implements ConsoleSink {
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

describe(ConsoleProbeLogger, () => {
	it.each(["info", "warn", "error"] as const)(
		"writes a %s event to the console method of its level as one JSON line",
		(level) => {
			const sink = new RecordingConsole();

			new ConsoleProbeLogger(sink)[level]("flume.x", { a: 1 });

			expect(sink.lines).toEqual([
				[level, JSON.stringify({ event: "flume.x", a: 1 })],
			]);
		},
	);
});
