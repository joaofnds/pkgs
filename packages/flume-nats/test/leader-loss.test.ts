import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock } from "@joaofnds/flume";
import {
	elapsed,
	NatsCluster,
	untilInFlight,
} from "@joaofnds/flume-test-support";
import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { NatsBroker } from "../src/nats-broker";
import { clusterInspector } from "./support/cluster-inspector";
import { clusterUrls } from "./support/cluster-urls";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { leaderFaultUnderLoad } from "./support/leader-fault-under-load";
import { serversOtherThan } from "./support/servers-other-than";
import { startedCluster } from "./support/started-cluster";

const systemClock = new SystemClock();

describe(NatsBroker, () => {
	describe("on a three-server cluster that loses the server leading a topic's stream and consumers", () => {
		let cluster: NatsCluster;
		let urls: string[];
		let inspector: JetStreamInspector;

		beforeAll(async () => {
			cluster = await startedCluster();
		}, 120_000);

		beforeEach(async () => {
			await Promise.all(
				NatsCluster.servers.map((server) => cluster.start(server)),
			);
			urls = await clusterUrls(cluster);
			inspector = await clusterInspector(urls);
		}, 60_000);

		afterEach(() => inspector.close());

		afterAll(() => cluster[Symbol.asyncDispose](), 120_000);

		it("resumes consuming and takes every confirmed emit to its effect, keeping the live instance's broadcast position", async () => {
			const evidence = await leaderFaultUnderLoad({
				inspector,
				urls,
				leaseMs: MIN_LEASE_MS,
				fault: async (leaders, requests) => {
					const killed = await leaders.gather();

					await cluster.pause(killed);
					await untilInFlight(requests, systemClock);
					await cluster.kill(killed);
					await leaders.electedWithout(killed);
				},
			});

			expect(evidence.effects).toBeGreaterThanOrEqual(
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
			);
		}, 120_000);

		it("keeps the live instance's broadcast position while no leader can be elected for longer than an idle position is kept", async () => {
			const evidence = await leaderFaultUnderLoad({
				inspector,
				urls,
				leaseMs: MIN_LEASE_MS,
				fault: async (leaders) => {
					const leader = await leaders.gather();
					const [peer] = serversOtherThan(leader);

					await Promise.all([cluster.kill(leader), cluster.kill(peer)]);
					await elapsed(
						broadcastThresholdMs(MIN_LEASE_MS) + 1_000,
						systemClock,
					);
					await Promise.all([cluster.start(leader), cluster.start(peer)]);
					await leaders.elected();
				},
			});

			expect(evidence.effects).toBeGreaterThanOrEqual(
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
			);
		}, 120_000);
	});
});
