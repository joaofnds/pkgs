import { describe, expect, it } from "bun:test";
import { RecordingConsole } from "../test-support/recording-console";
import { ConsoleProbeLogger } from "./console-probe-logger";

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
