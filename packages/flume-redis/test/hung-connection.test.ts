import { it } from "bun:test";
import { RetryPolicy } from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import {
	FaultProxy,
	hungConnectionScenario,
} from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src/index";
import { BrokerHarness, REDIS_URL } from "./support/harness";

const RECLAIM = {
	interval: 250,
	minIdleTime: 30_000,
	throughputThreshold: 1_000_000,
};

it("keeps every confirmed event exactly once and recovers after its connections hang", async () => {
	const topic = uniqueTopic();
	await using observer = await BrokerHarness.start({
		topics: [
			{
				name: topic,
				subscriptions: [{ name: "receipt", namespace: "ledger" }],
			},
		],
		reclaim: RECLAIM,
	});
	using proxy = await FaultProxy.start(REDIS_URL);

	await hungConnectionScenario({
		topic,
		proxy,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		hangMs: 3000,
		recoveryMs: 5000,
		// A hung read connection is given up after readTimeout plus 5000 ms.
		deliveryMs: 10_000,
		async open() {
			const broker = new RedisStreamsBroker({
				manifest: observer.manifest,
				registration: observer.registration,
				redis: { url: proxy.url },
				reclaim: RECLAIM,
				readTimeout: 1000,
				transport: {
					publish: { timeoutMs: 1000 },
					settlement: { timeoutMs: 1000 },
				},
			});
			await broker.connect();
			return broker;
		},
	});
}, 40_000);
