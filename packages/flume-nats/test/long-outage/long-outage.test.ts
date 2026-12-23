import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import { FaultProxy, longOutageScenario } from "@joaofnds/flume-test-support";
import { natsBroker } from "../../src/index";
import { brokerUrl } from "../broker-url";
import { heapAfterCollection } from "../support/heap-after-collection";
import { JetStreamInspector } from "../support/jetstream-inspector";
import {
	pendingIn,
	positionsIn,
	storedEventsIn,
} from "../support/jetstream-reads";

const systemClock = new SystemClock();
const random = new SystemRandom();
const OUTAGE_MS = 10 * 60_000;
const SAMPLE_EVERY_MS = 60_000;
/** Keeps the broadcast threshold, three leases, past the outage. */
const LEASE_MS = 240_000;
const SETTLE_WITHIN_MS = 30_000;
/** An event id has 36 characters, so a client that kept the id of each emit it refused would keep more than this for each. */
const EVENT_ID_BYTES = 36;

describe("NatsBroker across a long outage", () => {
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	it(
		"keeps nothing of the emits it refuses over ten minutes unreachable, and delivers what waited and what comes after",
		async () => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await longOutageScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				outageMs: OUTAGE_MS,
				sampleEveryMs: SAMPLE_EVERY_MS,
				settleWithinMs: SETTLE_WITHIN_MS,
				broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
				storedEvents: storedEventsIn((read) => read(inspector.manager)),
				pending: pendingIn((read) => read(inspector.manager)),
				positions: positionsIn((read) => read(inspector.manager)),
				heapAfterCollection,
				cut: () => {
					proxy.refuseNew();
					proxy.sever();
				},
				restore: () => proxy.acceptNew(),
			});

			expect(evidence).toEqual({
				keptPerRefusedEmitBytes: expect.any(Number),
				outageOutcomes: {
					disconnected: (OUTAGE_MS / 1_000) * PUBLISH_WINDOW_MAX_COUNT,
				},
				heldSlots: 4,
			});
			expect(evidence.keptPerRefusedEmitBytes).toBeLessThan(EVENT_ID_BYTES);
		},
		OUTAGE_MS + 3 * 60_000,
	);
});
