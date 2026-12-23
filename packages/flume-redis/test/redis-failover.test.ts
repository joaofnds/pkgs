import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Flume,
	PermanentFailure,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { failoverScenario, pollUntil } from "@joaofnds/flume-test-support";
import { redisBroker } from "../src/index";
import { CHECK_INTERVAL_MS } from "../src/redis-liveness";
import { MEMORY_READ_INTERVAL_MS } from "../src/redis-memory-guard";
import { billingInstance } from "./support/billing-instance";
import { refusal, refusedWithin } from "./support/emit-refusal";
import { FailoverServers } from "./support/failover-servers";
import { pendingIn, positionsIn, storedEventsIn } from "./support/redis-reads";
import { deliveryCountIn, settledIn } from "./support/replica-reads";

const LEASE_MS = 5_000;
/** A read once a second, plus what one read and one emit take. */
const REFUSAL_WITHIN_MS = MEMORY_READ_INTERVAL_MS + 500;
/** Long enough that the guard reads while no server answers. */
const OUTAGE_MS = 2 * MEMORY_READ_INTERVAL_MS;
/** What the failover, the broker's reconnect and the guard's next read may take together. */
const GUARD_READS_PROMOTED_WITHIN_MS = 30_000;
/** One check of the server's role, plus the dials that follow it. */
const MOVES_WITHIN_MS = CHECK_INTERVAL_MS + 5_000;

const systemClock = new SystemClock();
const random = new SystemRandom();

describe("RedisBroker across a failover", () => {
	let servers: FailoverServers;
	let flumes: Flume[] = [];

	beforeEach(async () => {
		servers = await FailoverServers.start(random, systemClock);
	}, 120_000);

	afterEach(async () => {
		const stops = await Promise.allSettled(flumes.map((flume) => flume.stop()));
		flumes = [];
		await servers[Symbol.asyncDispose]();

		const failures = stops.flatMap((stop) =>
			stop.status === "rejected" ? [stop.reason] : [],
		);
		if (failures.length > 0)
			throw new AggregateError(failures, "an instance failed to stop");
	});

	it("resumes consumption on the promoted replica, which delivers the held event again and fences its paused holder", async () => {
		const holderEndpoint = await servers.endpoint();
		const claimantEndpoint = await servers.endpoint();

		const evidence = await failoverScenario({
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			settleWithinMs: LEASE_MS + 15_000,
			storedEvents: storedEventsIn((read) => read(servers.replica)),
			pending: pendingIn((read) => read(servers.replica)),
			positions: positionsIn((read) => read(servers.replica)),
			broker: (role) =>
				redisBroker({
					url: role === "holder" ? holderEndpoint.url : claimantEndpoint.url,
					confirm: { replicas: 1 },
				}),
			stopReplication: async () => {
				await servers.replica.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
			},
			deliveryCountOnReplica: deliveryCountIn((read) => read(servers.replica)),
			settledOnReplica: settledIn((read) => read(servers.replica)),
			stallHolder: async () => holderEndpoint.stall(),
			resumeHolder: async () => holderEndpoint.resume(),
			failover: () => servers.failOver({ outageMs: 0 }),
		});

		expect({
			...evidence,
			storedAfterFailover: evidence.storedAfterFailover > 0,
		}).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			holderHandBacks: 0,
			storedAfterFailover: true,
		});
	}, 180_000);

	it("moves to the promoted replica when the primary it was connected to is demoted with its connections left open", async () => {
		const endpoint = await servers.endpoint();
		const topic = `orders.${random.id()}`;
		const flume = billingInstance({
			topic,
			url: endpoint.url,
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		const charge = new RecordingHandler();
		flume.on(topic, "charge", charge);
		await flume.start();
		await servers.switchOver();

		await pollUntil(
			"an emit is stored",
			async () => (await refusal(flume.emit(topic, 1))) === "stored",
			MOVES_WITHIN_MS,
			systemClock,
		);
		await pollUntil(
			"the event is handled",
			() => charge.events.length > 0,
			MOVES_WITHIN_MS,
			systemClock,
		);

		expect(charge.events.map(({ payload }) => payload)).toEqual([1]);
	}, 120_000);

	it("refuses every emit for memory across the failover, and accepts emits within a guard read of memory on the promoted replica falling below the threshold", async () => {
		const endpoint = await servers.endpoint();
		const topic = `orders.${random.id()}`;
		const flume = billingInstance({
			topic,
			url: endpoint.url,
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		await flume.start();
		await flume.emit(topic, 1);
		const promotedMaxmemory = await servers.fillMemory();
		await refusedWithin(flume, { topic, reason: "memory" }, systemClock);
		const storedBefore = await servers.storedOnReplica(topic);
		const outcomes = new Set<unknown>();

		await Promise.all([
			servers.failOver({ outageMs: OUTAGE_MS }),
			pollUntil(
				"the instance reconnects and its guard reads the promoted replica's memory",
				async () => {
					outcomes.add(await refusal(flume.emit(topic, 1)));
					const { connected, memory } = flume.status();
					return connected && memory?.maxBytes === promotedMaxmemory;
				},
				GUARD_READS_PROMOTED_WITHIN_MS,
				systemClock,
			),
		]);
		outcomes.add(await refusal(flume.emit(topic, 1)));
		const storedWhileRefused =
			(await servers.storedOnReplica(topic)) - storedBefore;
		await servers.freeMemory();
		await pollUntil(
			"an emit is stored",
			async () => (await refusal(flume.emit(topic, 1))) === "stored",
			REFUSAL_WITHIN_MS,
			systemClock,
		);

		expect({ outcomes, storedWhileRefused }).toEqual({
			outcomes: new Set(["memory"]),
			storedWhileRefused: 0,
		});
	}, 120_000);

	it("parks a failing delivery on the promoted replica while it refuses emits for memory", async () => {
		const endpoint = await servers.endpoint();
		const topic = `orders.${random.id()}`;
		const flumeProbe = new FakeProbe();
		const flume = billingInstance({
			topic,
			url: endpoint.url,
			probe: flumeProbe,
		});
		flumes.push(flume);
		const charging = Promise.withResolvers<void>();
		const fails = Promise.withResolvers<void>();
		flume.on(topic, "charge", {
			handle: async () => {
				charging.resolve();
				await fails.promise;
				throw new PermanentFailure("the order cannot be charged");
			},
		});
		await flume.start();
		await flume.emit(topic, "order-1");
		await charging.promise;
		const promotedMaxmemory = await servers.fillMemory();
		await servers.failOver({ outageMs: 0 });
		await pollUntil(
			"the guard reads the promoted replica's memory",
			() => flume.status().memory?.maxBytes === promotedMaxmemory,
			GUARD_READS_PROMOTED_WITHIN_MS,
			systemClock,
		);
		await refusedWithin(flume, { topic, reason: "memory" }, systemClock);

		fails.resolve();

		await pollUntil(
			"the order is parked",
			() => flumeProbe.parkedCalls.length > 0,
			10_000,
			systemClock,
		);
	}, 120_000);
});
