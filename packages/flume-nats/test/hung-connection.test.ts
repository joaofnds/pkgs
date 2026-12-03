import { it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { hungConnectionScenario } from "@joaofnds/flume-test-support";
import { NatsHarness } from "./support/nats-harness";

// A longer lease fails this test whenever a delivery is in flight at the cut,
// because the broker redelivers it only once the lease ends.
const EXECUTION = { handlerDeadlineMs: 1000, leaseMs: 15_000 };

it("delivers every confirmed event and recovers after its connections hang", async () => {
	const topic = uniqueTopic();
	const subscription = {
		retry: new RetryPolicy({ maxAttempts: 3 }),
		execution: EXECUTION,
	};
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	await harness.provision({
		subscriptions: [
			new Subscription({
				topic: new Topic(topic),
				name: "receipt",
				namespace: "ledger",
				...subscription,
				delivery: DeliveryMode.Competing,
				handler: { async handle() {} },
			}),
		],
		ackWaitMs: EXECUTION.leaseMs,
	});

	await hungConnectionScenario({
		topic,
		proxy,
		subscription,
		hangMs: 3000,
		confirmAgainWithinMs: 5000,
		deliverWithinMs: 20_000,
		open: () => harness.startBroker({ servers: proxy.url, timeout: 1000 }),
	});
}, 45_000);
