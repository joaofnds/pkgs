import { describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	elapsed,
	FaultProxy,
	OUTAGE_EMITS,
	outageBufferScenario,
} from "@joaofnds/flume-test-support";

import { RedisBroker, redisBroker } from "../src/redis-broker";
import { brokerUrl } from "./broker-url";

const systemClock = new SystemClock();
const random = new SystemRandom();
const OUTAGE_MS = 3_000;

describe(RedisBroker, () => {
	describe.concurrent("with an outage buffer", () => {
		it("stores and handles each event emitted while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());

			const outcomes = await outageBufferScenario({
				clock: systemClock,
				topic: `orders.${random.id()}`,
				broker: redisBroker({ url: proxy.url }),
				outage: async () => {
					proxy.refuseNew();
					proxy.sever();
					await elapsed(OUTAGE_MS, systemClock);
					proxy.acceptNew();
				},
			});

			expect(outcomes).toEqual({ stored: OUTAGE_EMITS });
		});

		it("stores and handles each event emitted while the server keeps silent", async () => {
			using proxy = await FaultProxy.start(brokerUrl());

			const outcomes = await outageBufferScenario({
				clock: systemClock,
				topic: `orders.${random.id()}`,
				broker: redisBroker({ url: proxy.url }),
				outage: async () => {
					proxy.stall();
					await elapsed(OUTAGE_MS, systemClock);
					proxy.resume();
				},
			});

			expect(outcomes).toEqual({ stored: OUTAGE_EMITS });
		});
	});
});
