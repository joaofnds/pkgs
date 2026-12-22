import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	PUBLISH_WINDOW_MAX_BYTES,
	PUBLISH_WINDOW_MAX_COUNT,
} from "@joaofnds/flume/testing";
import { FaultProxy, longOutageScenario } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../../src/index";
import { brokerUrl } from "../broker-url";
import { heapAfterCollection } from "../support/heap-after-collection";
import { pendingIn, positionsIn, storedEventsIn } from "../support/redis-reads";

const systemClock = new SystemClock();
const random = new SystemRandom();
const OUTAGE_MS = 10 * 60_000;
const SAMPLE_EVERY_MS = 60_000;
/** Keeps the broadcast threshold, three leases, past the outage. */
const LEASE_MS = 240_000;
/** The client dials again within its longest reconnect delay, 10 s, once the server answers. */
const SETTLE_WITHIN_MS = 30_000;

describe("RedisBroker across a long outage", () => {
	let inspector: ReturnType<typeof createClient>;

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	it(
		"keeps the heap within one publish window over ten minutes unreachable under publish load and loses no confirmed message",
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

			console.log(
				`heap after collection at the end of each minute of the outage, in bytes: ${evidence.heapSamples.join(", ")}`,
			);
			const [, second] = evidence.heapSamples;
			const last = evidence.heapSamples.at(-1);
			expect({
				heapGrowthWithinOneWindow:
					last !== undefined &&
					second !== undefined &&
					last - second <= PUBLISH_WINDOW_MAX_BYTES,
				outageOutcomes: evidence.outageOutcomes,
				heldSlots: evidence.heldSlots,
			}).toEqual({
				heapGrowthWithinOneWindow: true,
				outageOutcomes: {
					disconnected: (OUTAGE_MS / 1_000) * PUBLISH_WINDOW_MAX_COUNT,
				},
				heldSlots: 4,
			});
		},
		OUTAGE_MS + 3 * 60_000,
	);
});
