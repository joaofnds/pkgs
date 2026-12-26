import { beforeEach, describe, expect, it } from "bun:test";

import {
	LedgerEvidenceError,
	LostEventsError,
	rejectionOf,
	runOnClock,
} from "@joaofnds/flume-test-support";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { backlogDrain } from "../src/backlog-drain";
import { fleetControls } from "./fleet-controls";
import { handingBackOnce } from "./handing-back-once";
import { losingOneEvent } from "./losing-one-event";

const EVENTS = 250;
const SHARED = 2;

describe(backlogDrain, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("takes every event that waited to each shared subscription, and times the drain", async () => {
		const report = await runOnClock(
			clock,
			backlogDrain({ ...fleetControls(server.connect, clock), events: EVENTS }),
		);

		expect(report).toEqual({
			events: EVENTS,
			handled: EVENTS * SHARED,
			drainedMs: expect.any(Number),
		});
		expect(report.drainedMs).toBeGreaterThan(0);
	});

	it.each([
		{
			fault: "delivers a handled event again",
			faulty: handingBackOnce,
			error: LedgerEvidenceError,
		},
		{
			fault: "loses a confirmed event",
			faulty: losingOneEvent,
			error: LostEventsError,
		},
	])("fails when the broker $fault", async ({ faulty, error }) => {
		const broker = faulty(server.connect);

		const failure = await rejectionOf(
			runOnClock(
				clock,
				backlogDrain({ ...fleetControls(broker, clock), events: EVENTS }),
			),
		);

		expect(failure).toBeInstanceOf(error);
	});
});
