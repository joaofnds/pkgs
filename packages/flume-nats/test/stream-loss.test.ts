import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { NatsStreamsBroker } from "../src/index";

import { addressFor, subjectFor } from "../src/nats-address";
import { competingAddress } from "../src/test-support/addresses";
import {
	NatsHarness,
	RECOVERY_IDLE_HEARTBEAT_MS,
} from "./support/nats-harness";

const RESUME_TIMEOUT_MS = 10_000;
const OUTAGE_RESUME_TIMEOUT_MS = 15_000;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.concurrent(NatsStreamsBroker, () => {
	function subscription(name: string, topic = new Topic(uniqueTopic())) {
		return new Subscription({
			topic,
			name,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
		});
	}
	async function consuming(broker: NatsStreamsBroker, sub: Subscription) {
		const { topic } = sub;
		const received: string[] = [];
		const handle = await broker.consume(sub, async (msg: DeliveredMessage) => {
			received.push(new TextDecoder().decode(msg.body));
			await msg.ack();
		});
		await broker.publish(topic, encode("before"));
		await waitFor(() => received.includes("before"));
		// a competing durable ignores the instance id
		return { topic, durable: competingAddress(sub).durable, received, handle };
	}

	describe("when the stream is deleted mid-session", () => {
		it("reinspects a registered stream when its first finite NEXT has no responder", async () => {
			await using harness = await NatsHarness.start("stream-loss-consumers", {
				idleHeartbeat: 500,
			});
			const sub = subscription("before-next");
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker();
			let invoked = 0;
			const prepared = await broker.prepare(sub, async () => {
				invoked++;
			});
			await harness.jsm.streams.delete(competingAddress(sub).stream.name);
			await prepared.activate();
			expect(await prepared.lifetime.terminal).toMatchObject({
				scope: "subscription",
				reason: "missing-topology",
			});
			expect(invoked).toBe(0);
		});

		it(
			"ends each affected subscription and preserves evidence of the missing stream",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-consumers", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const sub = subscription("first"),
					other = subscription("second", sub.topic);
				await harness.provision({ subscriptions: [sub, other] });
				const broker = await harness.startBroker();
				const first = await consuming(broker, sub),
					second = await consuming(broker, other);
				const name = competingAddress(sub).stream.name;

				await harness.jsm.streams.delete(name);

				const outcomes = await Promise.all([
					first.handle.lifetime.terminal,
					second.handle.lifetime.terminal,
				]);
				expect(outcomes).toEqual([
					expect.objectContaining({ reason: "missing-topology" }),
					expect.objectContaining({ reason: "missing-topology" }),
				]);
				await expect(harness.jsm.streams.info(name)).rejects.toHaveProperty(
					"code",
					JetStreamApiCodes.StreamNotFound,
				);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);

		describe("by another client that recreates it during an outage", () => {
			it(
				"ends the old subscription after reconnect to a stream with no durable position",
				async () => {
					await using harness = await NatsHarness.start("stream-loss-outage", {
						idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
					});
					const { jsm, js, probe } = harness;
					const proxy = await harness.proxy();
					const sub = subscription("returning");
					await harness.provision({ subscriptions: [sub] });
					const name = competingAddress(sub).stream.name;
					const broker = await harness.startBroker({ servers: proxy.url });
					const { topic, received, handle } = await consuming(broker, sub);
					proxy.refuseNew();
					proxy.sever();
					await waitFor(() => probe.disconnectedCount > 0);

					await jsm.streams.delete(name);
					await jsm.streams.add({ name, subjects: [subjectFor(topic)] });
					await js.publish(subjectFor(topic), encode("during"));
					proxy.acceptNew();

					expect(await handle.lifetime.terminal).toMatchObject({
						status: "terminal",
						reason: "missing-topology",
					});
					expect(received).toEqual(["before"]);
				},
				OUTAGE_RESUME_TIMEOUT_MS + 20_000,
			);
		});

		it("rejects a publish to a deleted stream and leaves it missing", async () => {
			await using harness = await NatsHarness.start("stream-loss-publish");
			const { jsm } = harness;
			const topic = new Topic(uniqueTopic());
			await harness.provision({ topics: [topic] });
			const broker = await harness.startBroker();
			const name = addressFor(topic, harness.generation).stream.name;
			await broker.publish(topic, encode("before"));
			await jsm.streams.delete(name);

			await expect(
				broker.publish(topic, encode("after")),
			).rejects.toMatchObject({ outcome: "rejected" });

			await expect(jsm.streams.info(name)).rejects.toMatchObject({
				code: JetStreamApiCodes.StreamNotFound,
			});
		});
	});

	describe("when only the durable is deleted", () => {
		it(
			"leaves it deleted while the stream survives",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-durable", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const { jsm } = harness;
				const lost = subscription("orphaned"),
					intact = subscription("survivor", lost.topic);
				await harness.provision({ subscriptions: [lost, intact] });
				const broker = await harness.startBroker();
				const { durable, handle } = await consuming(broker, lost);
				const sibling = await consuming(broker, intact);
				const name = competingAddress(lost).stream.name;

				await jsm.consumers.delete(name, durable);

				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					scope: "subscription",
					reason: "missing-topology",
				});
				await broker.publish(sibling.topic, encode("after"));
				await waitFor(() => sibling.received.includes("after"));
				expect(sibling.handle.lifetime.state.status).toBe("running");
				await expect(jsm.consumers.info(name, durable)).rejects.toHaveProperty(
					"code",
					JetStreamApiCodes.ConsumerNotFound,
				);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);
	});
});
