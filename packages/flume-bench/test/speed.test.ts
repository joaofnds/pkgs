import { beforeEach, describe, expect, it } from "bun:test";
import { BrokerFactory } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import {
	ConditionUnmetError,
	rejectionOf,
	runOnClock,
} from "@joaofnds/flume-test-support";
import { RepeatedEventsError } from "../src/repeated-events-error";
import { speed } from "../src/speed";
import { handingBackOnce } from "./handing-back-once";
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

	it.each([
		{
			fault: "delivers a handled event again",
			faulty: handingBackOnce,
			error: RepeatedEventsError,
		},
		{
			fault: "loses one event and delivers another again",
			faulty: (factory: BrokerFactory) =>
				handingBackOnce(losingOneEvent(factory)),
			error: ConditionUnmetError,
		},
	])("fails when the broker $fault", async ({ faulty, error }) => {
		const broker = faulty(server.connect);

		const failure = await rejectionOf(
			runOnClock(clock, speed(speedControls(broker, clock))),
		);

		expect(failure).toBeInstanceOf(error);
	});
});
