import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	FaultProxy,
	faultUnderLoadScenario,
	untilInFlight,
} from "@joaofnds/flume-test-support";

import { natsBroker } from "../src/index";
import { NatsBroker } from "../src/nats-broker";
import {
	pendingIn,
	positionsIn,
	storedEventsIn,
} from "./support/jetstream-reads";
import { RestartableNats } from "./support/restartable-nats";

const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = 5_000;

describe(NatsBroker, () => {
	describe("across a restart of its server with its data", () => {
		let server: RestartableNats;

		beforeAll(async () => {
			server = await RestartableNats.up(random);
		}, 120_000);

		afterAll(async () => {
			await server[Symbol.asyncDispose]();
		}, 120_000);

		it("resumes consuming and takes every confirmed emit to its effect, keeping the live instance's broadcast position", async () => {
			using proxy = await FaultProxy.start(await server.url());

			const evidence = await faultUnderLoadScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				deliverWithinMs: LEASE_MS + 15_000,
				confirmAgainWithinMs: 30_000,
				broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
				storedEvents: storedEventsIn((read) => server.withManager(read)),
				pending: pendingIn((read) => server.withManager(read)),
				positions: positionsIn((read) => server.withManager(read)),
				fault: async (requests) => {
					proxy.stall();
					await untilInFlight(requests, systemClock);
					await server.stop();
					proxy.resume();
					await server.start();
					proxy.retarget(await server.url());
				},
			});

			expect({
				connectedStates: evidence.connectedStates,
				everyConfirmedEmitTookEffect:
					evidence.effects >=
					evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
			}).toEqual({
				connectedStates: [true, false, true],
				everyConfirmedEmitTookEffect: true,
			});
		}, 120_000);
	});
});
