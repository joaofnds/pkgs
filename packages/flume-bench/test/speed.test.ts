import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import {
	ConditionUnmetError,
	rejectionOf,
	runOnClock,
} from "@joaofnds/flume-test-support";
import { speed } from "../src/speed";
import { losingOneEvent } from "./losing-one-event";
import { speedControls } from "./speed-controls";
import { storingAfter } from "./storing-after";

describe(speed, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("keeps 1,000 emits waiting on the broker at a time", async () => {
		const storeMs = 500;
		const broker = storingAfter(server.connect, storeMs, clock);

		const { emitsPerSecond } = await runOnClock(
			clock,
			speed(speedControls(broker, clock)),
		);

		expect(emitsPerSecond).toBeCloseTo(2_000, -2);
	});

	it("measures how fast the events that waited are handled", async () => {
		const { handledPerSecond } = await runOnClock(
			clock,
			speed(speedControls(server.connect, clock)),
		);

		expect(handledPerSecond).toBeGreaterThan(1_000);
	});

	it("fails when an event is never handled", async () => {
		const broker = losingOneEvent(server.connect);

		const failure = await rejectionOf(
			runOnClock(clock, speed(speedControls(broker, clock))),
		);

		expect(failure).toBeInstanceOf(ConditionUnmetError);
	});
});
