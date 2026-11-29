import { expect, it } from "bun:test";
import {
	type DeliveredMessage,
	RetryPolicy,
	Subscription,
} from "@joaofnds/flume";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src/index";
import { parkingFenceKey } from "../src/redis-parking-keys";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it.each([
	{ maxPending: 2, lostReply: "TIME" },
	{ maxPending: 3, lostReply: "XREADGROUP" },
])(
	"recovers a recent own delivery and preserves a peer's grant with $maxPending parking slots after a lost $lostReply reply",
	async ({ maxPending, lostReply }) => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const reclaim = { interval: 250, minIdleTime: 30000, staggerMs: 0 };
		await using h = await BrokerHarness.start({
			redis: { url: proxy.url },
			consumerName: "original-reader",
			readCount: 1,
			reclaim,
			members: [{ name: "ship", parkingRetry: { maxPending } }],
		});
		const member = h.manifest.topics[0].subscriptions[0];
		const subscription = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
		const peer = new RedisStreamsBroker({
			redis: { url: REDIS_URL },
			manifest: h.manifest,
			registration: h.registration,
			consumerName: "peer-reader",
			reclaim,
		});
		const peerSeen = Promise.withResolvers<DeliveredMessage>();
		await peer.connect();
		try {
			const worker = await peer.prepare(subscription, async (message) => {
				if ((await message.disposition?.begin()) === "invoke")
					peerSeen.resolve(message);
			});
			await worker.activate();
			await h.broker.publish(member.topic, Uint8Array.of(1));
			await waitForResult(peerSeen.promise, "peer delivery");
			await worker.stop();
			expect(await worker.lifetime.terminal).toEqual({ status: "stopped" });
		} finally {
			await peer.close();
		}

		const state = h.addresses.parkingState(member.parking);
		const fences = Array.from({ length: maxPending }, (_, i) =>
			parkingFenceKey(state, i),
		);
		const peerGrants = await h.maint.mGet(fences);
		const body = Uint8Array.of(255, 0, 254, 128);
		const first = Promise.withResolvers<DeliveredMessage>();
		const redelivered = Promise.withResolvers<DeliveredMessage>();
		const settle = Promise.withResolvers<void>();
		const statuses: string[] = [];
		const consumer = await h.broker.prepare(
			subscription,
			async (message) => {
				if (message.deliveryCount === 1) {
					if ((await message.disposition?.begin()) !== "invoke") return;
					void proxy.dropRepliesAfter(lostReply);
					first.resolve(message);
					return;
				}
				redelivered.resolve(message);
				await settle.promise;
				if ((await message.disposition?.begin()) === "invoke")
					await message.ack();
			},
			undefined,
			() => {
				statuses.push(consumer.lifetime.state.status);
				proxy.resume();
				return true;
			},
		);
		try {
			await consumer.activate();
			await h.broker.publish(member.topic, body);
			const previous = await waitForResult(first.promise, "original delivery");
			const granted = await h.maint.mGet(fences);
			expect(granted.filter(Boolean)).toHaveLength(2);

			const recovered = await waitForResult(
				redelivered.promise,
				"own pending redelivery",
				10000,
			);

			expect(recovered.id).toBe(previous.id);
			expect(recovered.deliveryCount).toBe(2);
			expect(Uint8Array.from(recovered.body)).toEqual(body);
			expect(await h.maint.mGet(fences)).toEqual(peerGrants);
			expect(statuses).toEqual(["stalled"]);
			settle.resolve();
			const peerId = (await peerSeen.promise).id;
			const group = h.addresses.group(member, "");
			await waitFor(
				async () => (await h.pendingCount("orders", group, previous.id)) === 0,
			);
			expect(await h.pendingCount("orders", group, peerId)).toBe(1);
			await waitFor(() => consumer.lifetime.state.status === "running");
		} finally {
			settle.resolve();
			proxy.resume();
			await consumer.stop();
		}
		expect(await consumer.lifetime.terminal).toEqual({ status: "stopped" });
	},
	15000,
);
