import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { NatsStreamsBroker } from "../src/index";
import { competingAddress } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

describe(NatsStreamsBroker, () => {
	it.each([
		{
			name: "default",
			idleHeartbeat: undefined,
			heartbeatNanos: 15_000_000_000,
			expiresNanos: 30_000_000_000,
		},
		{
			name: "configured",
			idleHeartbeat: 500,
			heartbeatNanos: 500_000_000,
			expiresNanos: 1_000_000_000,
		},
	])(
		"sends the $name heartbeat and expiry to JetStream",
		async ({ idleHeartbeat, heartbeatNanos, expiresNanos }) => {
			await using harness = await NatsHarness.start("shared", {
				idleHeartbeat,
			});
			const sub = new Subscription({
				topic: new Topic(uniqueTopic()),
				name: "heartbeat",
				handler: { async handle() {} },
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
			});
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker();
			const requests = await harness.observePull(competingAddress(sub));

			await broker.consume(sub, async (message) => message.ack());

			const request = await requests[Symbol.asyncIterator]().next();
			expect(request.value?.json()).toMatchObject({
				idle_heartbeat: heartbeatNanos,
				expires: expiresNanos,
			});
		},
	);
});
