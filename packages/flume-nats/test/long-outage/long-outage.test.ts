import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import {
	EVENT_ID_BYTES,
	FaultProxy,
	LONG_OUTAGE,
	longOutageScenario,
} from "@joaofnds/flume-test-support";
import { natsBroker } from "../../src/index";
import { NatsBroker } from "../../src/nats-broker";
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

describe(NatsBroker, () => {
	describe("across a long outage", () => {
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
					...LONG_OUTAGE,
					clock: systemClock,
					random,
					topic: `orders.${random.id()}`,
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
						disconnected:
							(LONG_OUTAGE.outageMs / 1_000) * PUBLISH_WINDOW_MAX_COUNT,
					},
					heldSlots: 4,
				});
				expect(evidence.keptPerRefusedEmitBytes).toBeLessThan(EVENT_ID_BYTES);
			},
			LONG_OUTAGE.outageMs + 3 * 60_000,
		);
	});
});
