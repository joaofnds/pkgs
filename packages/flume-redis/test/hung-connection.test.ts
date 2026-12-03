import { describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import {
	FaultProxy,
	hungConnectionScenario,
} from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src/index";
import { BrokerHarness, REDIS_URL } from "./support/harness";

// A longer lease fails this test whenever a delivery is in flight at the cut,
// because the broker redelivers it only once the lease ends.
const EXECUTION = { handlerDeadlineMs: 1000, leaseMs: 15_000 };
const RECLAIM = {
	interval: 250,
	minIdleTime: EXECUTION.leaseMs,
	throughputThreshold: 1_000_000,
};

describe("RedisStreamsBroker", () => {
	it("delivers every confirmed event and recovers after its connections hang", async () => {
		const topic = uniqueTopic();
		await using observer = await BrokerHarness.start({
			topics: [
				{
					name: topic,
					subscriptions: [
						{ name: "receipt", namespace: "ledger", execution: EXECUTION },
					],
				},
			],
			reclaim: RECLAIM,
		});
		using proxy = await FaultProxy.start(REDIS_URL);

		await hungConnectionScenario({
			topic,
			proxy,
			subscription: {
				retry: new RetryPolicy({ maxAttempts: 5 }),
				execution: EXECUTION,
			},
			hangMs: 3000,
			confirmAgainWithinMs: 5000,
			deliverWithinMs: 20_000,
			async open() {
				const broker = new RedisStreamsBroker({
					manifest: observer.manifest,
					registration: observer.registration,
					redis: { url: proxy.url, socket: { connectTimeout: 1000 } },
					reclaim: RECLAIM,
					transport: {
						publish: { timeoutMs: 1000 },
						settlement: { timeoutMs: 1000 },
					},
				});
				await broker.connect();
				return broker;
			},
		});
	}, 45_000);

	it("leaves a ready connection open past its connect timeout", async () => {
		let dials = 0;
		using proxy = await FaultProxy.start(REDIS_URL, () => {
			dials += 1;
		});
		await using harness = await BrokerHarness.start({
			members: [{ name: "steady", maxAttempts: 3 }],
			redis: { url: proxy.url, socket: { connectTimeout: 200 } },
		});
		await harness.broker.consume(
			new Subscription({
				topic: new Topic("orders"),
				name: "steady",
				handler: { async handle() {} },
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
			}),
			async (msg) => msg.ack(),
		);
		const opened = dials;

		await sleep(1000);

		expect(dials).toBe(opened);
	});

	it("recovers when its route check after a reconnect answers late", async () => {
		const topic = uniqueTopic();
		await using observer = await BrokerHarness.start({
			topics: [{ name: topic, subscriptions: [{ name: "receipt" }] }],
			reclaim: RECLAIM,
		});
		using proxy = await FaultProxy.start(REDIS_URL);
		const broker = new RedisStreamsBroker({
			manifest: observer.manifest,
			registration: observer.registration,
			redis: { url: proxy.url },
			reclaim: RECLAIM,
			transport: {
				publish: { timeoutMs: 1000 },
				settlement: { timeoutMs: 1000 },
			},
		});
		await broker.connect();
		const publish = () => broker.publish(new Topic(topic), new Uint8Array([1]));
		try {
			await publish();
			const checking = proxy.stallOn("TYPE");
			proxy.sever();
			await checking;
			await sleep(1500);
			proxy.resume();

			await waitFor(
				() =>
					publish().then(
						() => true,
						() => false,
					),
				{
					timeout: 5000,
					interval: 100,
					message: "the broker should publish again once Redis answers",
				},
			);
		} finally {
			await broker.close();
		}
	});
});
