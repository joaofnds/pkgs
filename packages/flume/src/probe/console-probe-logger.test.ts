import { describe, expect, it } from "bun:test";

import { RecordingConsole } from "../test-support/recording-console";
import { FakeClock } from "../testing/fake-clock";
import { ConsoleProbeLogger } from "./console-probe-logger";

describe(ConsoleProbeLogger, () => {
	it.each(["info", "warn", "error"] as const)(
		"writes a %s event to the console method of its level as one JSON line with its level and time",
		(level) => {
			const sink = new RecordingConsole();
			const clock = new FakeClock(new Date("2026-03-01T10:00:00.250Z"));

			new ConsoleProbeLogger(sink, clock)[level]("flume.x", { a: 1 });

			expect(sink.lines).toEqual([
				[
					level,
					JSON.stringify({
						level,
						time: "2026-03-01T10:00:00.250Z",
						event: "flume.x",
						a: 1,
					}),
				],
			]);
		},
	);
});
