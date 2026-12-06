import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemRandom, Topic } from "@joaofnds/flume";
import { createConnection, RedisConnection } from "../src/redis-connection";
import { gapsKey, sweepIntentKey, topicStreamKey } from "../src/redis-keys";
import { RedisRetentionSweep } from "../src/redis-retention-sweep";
import { RedisTopologyStore } from "../src/redis-topology-store";
import { RedisTransactions } from "../src/redis-transactions";
import { brokerUrl } from "./broker-url";

const random = new SystemRandom();

describe(RedisTopologyStore, () => {
	let control: RedisConnection;
	let transaction: RedisConnection;
	let topology: RedisTopologyStore;
	let retention: RedisRetentionSweep;

	beforeAll(async () => {
		control = createConnection({
			url: brokerUrl(),
			name: "topology-test",
			random,
		});
		transaction = createConnection({
			url: brokerUrl(),
			name: "topology-test-transaction",
			random,
		});
		await Promise.all([control.connect(), transaction.connect()]);
		const transactions = new RedisTransactions(transaction);
		topology = new RedisTopologyStore(control, transactions);
		retention = new RedisRetentionSweep(control, transactions);
	});

	afterAll(() => Promise.all([control.destroy(), transaction.destroy()]));

	/** Leaves the gap totals a sweep writes for a subscription that never read the topic's messages, and an intent of a sweep still in flight. */
	async function sweptWithIntentInFlight(topic: Topic): Promise<void> {
		const stream = topicStreamKey(topic);
		await control.xAdd(stream, "1-0", { envelope: "1" });
		await control.xGroupCreate(stream, "billing:charge", "0");
		await retention.sweep({
			topic,
			strategy: "window",
			cutoffMs: 2,
			periodMs: 60_000,
			signal: new AbortController().signal,
			counted: () => {},
			parkings: [],
			expired: () => {},
		});
		await control.xAdd(sweepIntentKey(topic), "*", { at: "0" });
	}

	describe("deleteTopic", () => {
		it("deletes the topic's gap totals and sweep intents", async () => {
			const topic = new Topic(`orders.${random.id()}`);
			await sweptWithIntentInFlight(topic);
			const before = await control.exists([
				gapsKey(topic),
				sweepIntentKey(topic),
			]);

			await topology.deleteTopic(topic);

			expect({
				before,
				after: await control.exists([gapsKey(topic), sweepIntentKey(topic)]),
			}).toEqual({ before: 2, after: 0 });
		});
	});
});
