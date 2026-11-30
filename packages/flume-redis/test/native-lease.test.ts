import { expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveredMessage,
	DeliveryAdmission,
	Flume,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { RedisStreamsBroker } from "../src";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it("reclaims on the default native idle clock across three replicas and two processing durations", async () => {
	await using first = await BrokerHarness.start({
		members: [{ name: "lease", execution: { slots: 1 } }],
		admission: new DeliveryAdmission(),
		reclaim: {},
	});
	const cleanup = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	try {
		const member = first.manifest.topics[0].subscriptions[0];
		const sub = new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
		const replica = async (consumerName: string) => {
			const broker = new RedisStreamsBroker({
				manifest: first.manifest,
				registration: first.registration,
				redis: { url: REDIS_URL },
				consumerName,
				admission: new DeliveryAdmission(),
			});
			cleanup.defer(() => broker.close());
			await broker.connect();
			return broker;
		};
		const second = await replica("second"),
			third = await replica("third");
		const seen: number[] = [];
		const initial = Promise.withResolvers<DeliveredMessage>();
		await first.broker.consume(sub, async (msg) => {
			seen.push(performance.now());
			initial.resolve(msg);
			await release.promise;
		});
		await first.broker.publish(member.topic, Buffer.from("transient"));
		const old = await initial.promise;

		const retried = Promise.withResolvers<DeliveredMessage>();
		const retrySettled = Promise.withResolvers<number>();
		const stream = first.stream(member.topic),
			group = first.group(member.topic.name, member.name);
		const secondHandle = await second.consume(sub, async (msg) => {
			seen.push(performance.now());
			retried.resolve(msg);
			await sleep(6000);
			await msg.nack();
			retrySettled.resolve(performance.now());
		});
		const retry = await retried.promise;
		expect(old.execution?.signal.aborted).toBe(true);
		await expect(old.ack()).rejects.toBeInstanceOf(SettlementUnconfirmedError);
		const settled = Promise.withResolvers<DeliveredMessage>();
		await third.consume(sub, async (msg) => {
			seen.push(performance.now());
			await msg.ack();
			settled.resolve(msg);
		});
		const nackedAt = await retrySettled.promise;
		const [afterNack] = await first.maint.xPendingRange(
			stream,
			group,
			old.id,
			old.id,
			1,
		);
		expect([String(afterNack.consumer), afterNack.deliveriesCounter]).toEqual([
			"second",
			2,
		]);
		expect(afterNack.millisecondsSinceLastDelivery).toBeGreaterThanOrEqual(
			5900,
		);
		await secondHandle.stop();
		const success = await settled.promise;

		expect(
			[old, retry, success].map((msg) => [msg.id, msg.deliveryCount]),
		).toEqual([
			[old.id, 1],
			[old.id, 2],
			[old.id, 3],
		]);
		expect(seen[2] - nackedAt).toBeLessThan(30000);
		const intervals = seen.slice(1).map((at, index) => at - seen[index]);
		for (const ms of intervals) {
			expect(ms).toBeGreaterThanOrEqual(29900);
			expect(ms).toBeLessThan(34000);
		}
		expect(
			await first.pendingCount(
				member.topic.name,
				first.group(member.topic.name, member.name),
				old.id,
			),
		).toBe(0);
	} finally {
		release.resolve();
		await cleanup.disposeAsync();
	}
}, 70_000);

it("recovers a one-second transient handler failure on the first default Redis retry", async () => {
	await using h = await BrokerHarness.start({
		reclaim: {},
		members: [{ name: "transient", namespace: "p6" }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "p6",
		probe,
		codec: new JsonCodec(),
		clock: new SystemClock(),
	});
	const resource = `${h.stream(member.topic)}:resource-lock`;
	const seen: number[] = [];
	app.on(member, {
		async handle(event) {
			seen.push(event.deliveryCount);
			const acquired = await h.maint.set(resource, "job-owner", { NX: true });
			if (!acquired) throw new Error("Resource is locked");
		},
	});
	try {
		await app.start();
		await h.maint.set(resource, "other-owner", { PX: 1000 });
		await app.emit(member.topic.name, new JsonRecord([["job", 1]]));
		await waitFor(() => probe.failedCalls.length === 1);
		expect(seen).toEqual([1]);
		await waitFor(async () => (await h.maint.exists(resource)) === 0);
		expect(seen).toEqual([1]);
		await waitFor(() => probe.processedCalls.length === 1, {
			timeout: 34000,
			interval: 25,
		});
		expect(seen).toEqual([1, 2]);
		expect(String(await h.maint.get(resource))).toBe("job-owner");
		expect(probe.deadLetteredCalls).toEqual([]);
	} finally {
		await app.stop();
		await h.maint.del(resource);
	}
}, 36000);

it("runs and processes each of three near-deadline messages once with one slot and a peer consumer", async () => {
	await using h = await BrokerHarness.start({
		members: [
			{
				name: "near",
				namespace: "lease",
				execution: { slots: 1, handlerDeadlineMs: 2000 },
			},
		],
		admission: new DeliveryAdmission(),
		reclaim: {},
	});
	const member = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe();
	const cleanup = new AsyncDisposableStack();
	try {
		const peer = new RedisStreamsBroker({
			manifest: h.manifest,
			registration: h.registration,
			redis: { url: REDIS_URL },
			consumerName: "peer",
			admission: new DeliveryAdmission(),
		});
		cleanup.defer(() => peer.close());
		await peer.connect();
		const apps = [h.broker, peer].map((broker) => {
			const app = new Flume({
				namespace: "lease",
				broker,
				probe,
				clock: new SystemClock(),
				codec: new JsonCodec(),
			});
			app.on(member, {
				async handle() {
					await sleep(1600);
				},
			});
			return app;
		});
		for (const app of apps) {
			await app.start();
			cleanup.defer(() => app.stop());
		}
		for (const n of [1, 2, 3])
			await apps[0].emit("orders", new JsonRecord([["n", n]]));
		const ids = (await h.entries("orders")).map((entry) => entry.id);

		await waitFor(() => probe.processedCalls.length === 3, {
			timeout: 15_000,
		});

		expect(probe.handlerInvocations.map((msg) => msg.id).sort()).toEqual(ids);
		expect(probe.processedCalls.map(({ msg }) => msg.id).sort()).toEqual(ids);
		expect(probe.deadLetteredCalls).toEqual([]);
		expect(await h.entries(member.parking)).toEqual([]);
	} finally {
		await cleanup.disposeAsync();
	}
}, 30_000);
