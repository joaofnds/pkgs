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

it("keeps every confirmed event exactly once and recovers after its connections hang", async () => {
	const topic = uniqueTopic();
	const retry = new RetryPolicy({ maxAttempts: 3 });
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	await harness.provision({
		subscriptions: [
			new Subscription({
				topic: new Topic(topic),
				name: "receipt",
				namespace: "ledger",
				retry,
				delivery: DeliveryMode.Competing,
				handler: { async handle() {} },
			}),
		],
	});

	await hungConnectionScenario({
		topic,
		proxy,
		retry,
		hangMs: 3000,
		recoveryMs: 5000,
		deliveryMs: 5000,
		open: () => harness.startBroker({ servers: proxy.url, timeout: 1000 }),
	});
}, 30_000);
