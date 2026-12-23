import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import {
	EVENT_ID_BYTES,
	FaultProxy,
	LONG_OUTAGE,
	longOutageScenario,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../../src/index";
import { RedisBroker } from "../../src/redis-broker";
import { brokerUrl } from "../broker-url";
import { heapAfterCollection } from "../support/heap-after-collection";
import { pendingIn, positionsIn, storedEventsIn } from "../support/redis-reads";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe("across a long outage", () => {
		let inspector: ReturnType<typeof createClient>;

		beforeAll(async () => {
			inspector = createClient({ url: brokerUrl() });
			await inspector.connect();
		});

		afterAll(() => inspector.destroy());

		it(
			"keeps nothing of the emits it refuses over ten minutes unreachable, and delivers what waited and what comes after",
			async () => {
				using proxy = await FaultProxy.start(brokerUrl());

				const evidence = await longOutageScenario({
					...LONG_OUTAGE,
					clock: systemClock,
					random,
					topic: `orders.${random.id()}`,
					broker: redisBroker({ url: proxy.url }),
					storedEvents: storedEventsIn((read) => read(inspector)),
					pending: pendingIn((read) => read(inspector)),
					positions: positionsIn((read) => read(inspector)),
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
