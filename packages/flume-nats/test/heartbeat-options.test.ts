import { describe, expect, it } from "bun:test";
import { Socket } from "node:net";
import {
	DeliveryAdmission,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic } from "@joaofnds/flume-tck";
import { createInbox } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { NatsStreamsBroker } from "../src/index";
import { PullReplyInbox } from "../src/pull-reply-inbox";
import { competingAddress } from "../src/test-support/addresses";
import { NATS_URL, NatsHarness } from "./support/nats-harness";

describe(NatsStreamsBroker, () => {
	it.each([
		{
			name: "default",
			idleHeartbeat: undefined,
			heartbeatNanos: 2_500_000_000,
			expiresNanos: 5_000_000_000,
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
			const admission = new DeliveryAdmission({
				now: () => 0,
				random: () => 0,
				after(ms, wake) {
					const timer = setTimeout(wake, ms);
					return () => clearTimeout(timer);
				},
			});
			const broker = await harness.startBroker({}, undefined, { admission });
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

it.each([
	{ now: 3500, sent: true },
	{ now: 4500, sent: false },
])(
	"checks the monotonic grant again at SDK submission after $now ms",
	async ({ now, sent }) => {
		const native = await connect({ servers: NATS_URL });
		const socket = new Socket();
		try {
			const subject = createInbox();
			const reply = createInbox();
			const writes = native.subscribe(subject);
			let elapsed = 0;
			const admission = new DeliveryAdmission({
				now: () => elapsed,
				random: () => 0,
				after: () => () => {},
			});
			const binding = admission.bind(subject, {
				slots: 1,
				frameBytes: 65536,
				leaseMs: 30000,
				handlerTimeoutMs: 10000,
				settlementTimeoutMs: 5000,
			});
			const batch = await binding.reserve(1);
			const inbox = new PullReplyInbox(
				native,
				() => socket,
				async () => {},
			);
			let cancelled = false;
			const retire = inbox.begin(
				socket,
				batch,
				5000,
				new AbortController().signal,
				() => {
					cancelled = true;
				},
			);
			inbox.connection.subscribe(reply, { callback() {} });
			elapsed = now;
			const command = JSON.stringify({
				batch: 1,
				expires: 5000000000,
				idle_heartbeat: 2500000000,
			});
			inbox.connection.publish(subject, command, { reply });
			inbox.connection.publish(subject, command, { reply });
			native.publish(subject, "end");
			const received = [];
			for await (const msg of writes) {
				if (msg.string() === "end") break;
				received.push(msg.json());
			}
			expect(cancelled).toBe(!sent);
			expect(received).toEqual(
				sent
					? [{ batch: 1, expires: 1500000000, idle_heartbeat: 750000000 }]
					: [],
			);
			retire();
			binding.close();
		} finally {
			socket.destroy();
			await native.close();
		}
	},
);
