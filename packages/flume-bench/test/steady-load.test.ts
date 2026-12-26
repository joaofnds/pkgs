import { beforeEach, describe, expect, it } from "bun:test";

import { BrokerFactory } from "@joaofnds/flume";
import {
	LedgerEvidenceError,
	LostEventsError,
	rejectionOf,
	runOnClock,
} from "@joaofnds/flume-test-support";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { steadyLoad } from "../src/steady-load";
import { UnconfirmedEmitsError } from "../src/unconfirmed-emits-error";
import { fleetControls } from "./fleet-controls";
import { handingBackOnce } from "./handing-back-once";
import { leavingEmitsUnknown } from "./leaving-emits-unknown";
import { losingOneEvent } from "./losing-one-event";
import { storingAfter } from "./storing-after";

const OFFER = { eventsPerSecond: 100, forMs: 500 };
const OFFERED = 50;
const SHARED = 2;
const WORKERS = 4;

describe(steadyLoad, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("takes every event offered in its time to each shared subscription and to every worker's broadcast", async () => {
		const { events, handled } = await runOnClock(
			clock,
			steadyLoad({ ...fleetControls(server.connect, clock), ...OFFER }),
		);

		expect({ events, handled }).toEqual({
			events: OFFERED,
			handled: OFFERED * (SHARED + WORKERS),
		});
	});

	it("times emits and deliveries from the moment each event was due", async () => {
		const storeMs = 200;
		const broker = storingAfter(server.connect, storeMs, clock);

		const { emitMs, deliveredMs } = await runOnClock(
			clock,
			steadyLoad({ ...fleetControls(broker, clock), ...OFFER }),
		);

		expect([emitMs.p50, deliveredMs.p50]).toEqual([
			expect.closeTo(storeMs, -1),
			expect.closeTo(storeMs, -1),
		]);
	});

	it.each<{
		fault: string;
		faulty: (factory: BrokerFactory) => BrokerFactory;
		error: new (...args: never[]) => Error;
	}>([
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
		{
			fault: "leaves an emit without a confirmation",
			faulty: leavingEmitsUnknown,
			error: UnconfirmedEmitsError,
		},
	])("fails when the broker $fault", async ({ faulty, error }) => {
		const broker = faulty(server.connect);

		const failure = await rejectionOf(
			runOnClock(
				clock,
				steadyLoad({ ...fleetControls(broker, clock), ...OFFER }),
			),
		);

		expect(failure).toBeInstanceOf(error);
	});
});
