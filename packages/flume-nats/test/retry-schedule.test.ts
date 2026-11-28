import { expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryAdmission,
	DeliveryMode,
	Flume,
	JsonCodec,
	JsonRecord,
	MAX_LIVE_FRAME_BYTES,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { addressFor } from "../src/nats-address";
import { competingAddress } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

function subscription(leaseMs = 30000) {
	return new Subscription({
		topic: new Topic(uniqueTopic()),
		namespace: "service",
		name: "retry",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		handler: { async handle() {} },
		execution: { slots: 1, handlerDeadlineMs: 2000, leaseMs },
	});
}

it.each([
	"confirmed",
	"lost before acceptance",
	"lost after acceptance",
] as const)(
	"preserves the durable retry schedule after sender replacement when NAK is %s",
	async (path) => {
		const lease = 15000,
			delay = 750;
		await using harness = await NatsHarness.start();
		const sub = subscription(lease);
		await harness.provision({ subscriptions: [sub], ackWaitMs: lease });
		const proxy = await harness.proxy();
		const sender = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			undefined,
			{ transport: { settlement: { timeoutMs: 200 } } },
		);
		const received = Promise.withResolvers<DeliveredMessage>();
		await sender.consume(sub, async (msg) => received.resolve(msg));
		const issued = performance.now();
		await sender.publish(sub.topic, Uint8Array.of(1));
		const msg = await received.promise;
		expect(msg.deliveryCount).toBe(1);
		const fault =
			path === "lost before acceptance"
				? proxy.stallOn("-NAK")
				: path === "lost after acceptance"
					? proxy.dropRepliesAfter("-NAK")
					: undefined;
		const failed = performance.now();
		const result = msg.nack(delay).then(
			() => undefined,
			(error: unknown) => error,
		);
		if (fault) await fault;
		if (path === "lost before acceptance") proxy.sever();
		if (path === "confirmed") expect(await result).toBeUndefined();
		else expect(await result).toBeInstanceOf(SettlementUnconfirmedError);
		await sender.close();
		const next = Promise.withResolvers<{ at: number; count: number }>();
		const receiver = await harness.startBroker({}, undefined, {
			transport: { settlement: { timeoutMs: 200 } },
		});
		await receiver.consume(sub, async (msg) => {
			const at = performance.now();
			await msg.ack();
			next.resolve({ at, count: msg.deliveryCount });
		});
		const second = await next.promise;

		expect(second.count).toBe(2);
		if (path === "lost before acceptance")
			expect(second.at - issued).toBeGreaterThanOrEqual(lease - 5);
		else {
			expect(second.at - failed).toBeGreaterThanOrEqual(delay - 5);
			expect(second.at - issued).toBeLessThan(lease / 2);
		}
		const address = competingAddress(sub);
		const durable = await harness.jsm.consumers.info(
			address.stream.name,
			address.durable,
		);
		expect(durable.config.ack_wait).toBe(lease * 1000000);
		expect(durable.config.backoff ?? []).toEqual([]);
	},
	22000,
);

it("rejects a delivery whose native pull aged past its dispatch margin and admits a fresh pull", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const sub = subscription();
	await harness.provision({ subscriptions: [sub] });
	let now = 30000;
	let firstGrant = true;
	const admission = new DeliveryAdmission({
		now: () => {
			if (!firstGrant) return now;
			firstGrant = false;
			return 0;
		},
		random: () => 0,
		after(ms, wake) {
			const timer = setTimeout(wake, ms);
			return () => clearTimeout(timer);
		},
	});
	const broker = await harness.startBroker({}, undefined, { admission });
	const pulls = await harness.observePull(competingAddress(sub));
	const received = Promise.withResolvers<string>();
	const calls: string[] = [];
	await broker.consume(sub, async (msg) => {
		calls.push(msg.id);
		await msg.ack();
		received.resolve(msg.id);
	});
	await pulls[Symbol.asyncIterator]().next();
	const { subject, durable } = competingAddress(sub);
	const failure = {
		subject,
		durable,
		name: "DeliveryAdmissionError",
		message: "delivery admission: lease",
	};
	expect(harness.probe.deliveryFailures).toEqual([
		{ ...failure, stage: "pull", dispatchEntered: false },
	]);
	now += 30000;
	await broker.publish(sub.topic, Uint8Array.of(1));
	await waitFor(() => harness.probe.deliveryFailures.length === 2);
	expect(harness.probe.deliveryFailures[1]).toEqual({
		...failure,
		stage: "delivery",
		position: "1",
		dispatchEntered: false,
	});
	await broker.publish(sub.topic, Uint8Array.of(2));

	expect(await received.promise).toBe("2");
	expect(calls).toEqual(["2"]);
	const info = await harness.jsm.consumers.info(
		competingAddress(sub).stream.name,
		competingAddress(sub).durable,
	);
	expect(info.num_ack_pending).toBe(1);
});

it("quarantines oversized headerless native bodies through the registered worker with their scoped position", async () => {
	await using harness = await NatsHarness.start();
	const sub = subscription();
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const address = addressFor(sub.topic, harness.generation);
	const max = (await harness.jsm.streams.info(address.stream.name)).config
		.max_msg_size;
	const bodies = [
		new Uint8Array(MAX_LIVE_FRAME_BYTES + 1).fill(65),
		new Uint8Array(max).fill(66),
	];
	const broker = await harness.startBroker();
	const app = new Flume({
		namespace: "service",
		broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	let invocations = 0;
	app.on(member, {
		async handle() {
			invocations++;
		},
	});
	await app.start();
	try {
		for (const body of bodies) await harness.js.publish(address.subject, body);
		const consumer = competingAddress(sub);
		await waitFor(
			async () =>
				(
					await harness.jsm.consumers.info(
						consumer.stream.name,
						consumer.durable,
					)
				).ack_floor.stream_seq === 2,
		);
		const stream = topology.streamReceipt(member.parking).stream;
		for (const [index, body] of bodies.entries()) {
			const seq = index + 1;
			const stored = await harness.jsm.streams.getMessage(stream, { seq });
			if (!stored) throw new Error("expected confirmed quarantine record");
			const parked = DeadLetter.parse(stored.data);
			expect(parked.details.source).toEqual({
				cause: "invalid-envelope",
				brokerId: String(seq),
				provenance: {
					generation: harness.generation,
					position: String(seq),
					format: "native-body",
				},
			});
			expect(parked.details.destination).toBe(member.parking.key());
			expect(parked.body).toEqual(body);
			expect(parked.originalId).toBeUndefined();
		}
		expect(invocations).toBe(0);
	} finally {
		await app.stop();
	}
});

it.each([false, true])(
	"runs a transient handler on the durable retry curve with a custom policy: %s",
	async (custom) => {
		await using harness = await NatsHarness.start();
		const attempts: number[] = [];
		const hook = ({ attempt }: { attempt: number }): number | undefined => {
			attempts.push(attempt);
			switch (attempt) {
				case 1:
					return undefined;
				case 2:
					throw new Error("backoff hook failed");
				case 3:
					return Number.NaN;
				case 4:
					return Promise.reject(
						new Error("mistaken async hook"),
					) as unknown as number;
				default:
					return 8;
			}
		};
		const sub = new Subscription({
			topic: new Topic(uniqueTopic()),
			name: "retry",
			namespace: "service",
			delivery: DeliveryMode.Competing,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: custom ? 6 : 5 }),
			...(custom
				? {
						retryDelay: {
							initialMs: 20,
							maximumMs: 40,
							multiplier: 4,
							jitterLowerFraction: 0.5,
						},
						hookRevision: "v1",
						backoff: hook,
					}
				: {}),
		});
		const topology = await harness.provision({ subscriptions: [sub] });
		const member = topology.manifest.requireSubscription(sub);
		const replies = await harness.observeAcks(competingAddress(sub));
		const delays: number[] = [];
		const observed = (async () => {
			for await (const reply of replies) {
				const payload = reply.string();
				if (payload === "+ACK") break;
				if (payload.startsWith("-NAK "))
					delays.push(JSON.parse(payload.slice(5)).delay / 1000000);
			}
		})();
		const probe = new FakeProbe();
		const app = new Flume({
			namespace: "service",
			broker: await harness.startBroker(),
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
		const calls: number[] = [];
		app.on(
			member,
			{
				async handle() {
					calls.push(performance.now());
					if (custom ? calls.length < 6 : calls.length <= 2)
						throw new Error("temporarily unavailable");
				},
			},
			custom ? { hookRevision: "v1", backoff: hook } : undefined,
		);
		await app.start();
		try {
			await app.emit(sub.topic.name, new JsonRecord([["field", "test"]]));
			await waitFor(() => probe.processedCalls.length === 1);
			await observed;
			const ranges = custom
				? [
						[10, 20],
						[20, 40],
						[20, 40],
						[20, 40],
						[4, 8],
					]
				: [
						[500, 1000],
						[1000, 2000],
					];
			expect(delays).toHaveLength(ranges.length);
			for (const [i, [minimum, maximum]] of ranges.entries()) {
				expect(delays[i]).toBeGreaterThanOrEqual(minimum);
				expect(delays[i]).toBeLessThanOrEqual(maximum);
				expect(calls[i + 1] - calls[i]).toBeGreaterThanOrEqual(delays[i] - 2);
			}
			expect(attempts).toEqual(custom ? [1, 2, 3, 4, 5] : []);
			expect(probe.retryFallbacks).toEqual(custom ? ["hook-threw"] : []);
		} finally {
			replies.unsubscribe();
			await app.stop();
		}
	},
);

it("retains the sixth unhandled delivery on parking failure and confirms the seventh without invoking a handler", async () => {
	const lease = 15000;
	await using harness = await NatsHarness.start();
	const sub = subscription(lease);
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: lease,
	});
	const member = topology.manifest.requireSubscription(sub);
	const address = competingAddress(sub);
	const proxy = await harness.proxy();
	const probe = new FakeProbe();
	let invoked = 0;
	const application = async (servers?: string) => {
		const broker = await harness.startBroker(
			{ ...(servers && { servers }), reconnect: false },
			undefined,
			{
				transport: {
					settlement: { timeoutMs: 250 },
					publish: { timeoutMs: 300 },
				},
			},
		);
		const app = new Flume({
			namespace: "service",
			clock: new SystemClock(),
			codec: new JsonCodec(),
			probe,
			broker,
		});
		app.on(member, {
			async handle() {
				invoked++;
			},
		});
		return { app, broker };
	};
	const first = await application(proxy.url);
	await first.app.emit(sub.topic.name, new JsonRecord([["data", "intact"]]));
	const original = await harness.jsm.streams.getMessage(address.stream.name, {
		seq: 1,
	});
	if (!original) throw new Error("missing source record");
	const durable = await harness.js.consumers.get(
		address.stream.name,
		address.durable,
	);
	for (let i = 1; i <= 5; i++) {
		const native = await durable.next({ expires: 1000 });
		expect(native?.info.deliveryCount).toBe(i);
		native?.nak();
	}
	const parking = addressFor(member.parking, harness.generation);
	const held = proxy.stallOn(parking.subject);
	await first.app.start();
	await held;
	proxy.sever();
	await waitFor(() => probe.settlementFailedCalls.length > 0);
	expect(probe.settlementFailedCalls[0].msg.deliveryCount).toBe(6);
	expect(
		(await harness.jsm.streams.info(parking.stream.name)).state.messages,
	).toBe(0);
	expect((await durable.info()).num_ack_pending).toBe(1);
	await first.app.stop();
	await first.broker.close();
	const next = await application();
	await next.app.start();
	try {
		await waitFor(() => probe.deadLetteredCalls.length === 1, {
			timeout: 20000,
		});
		const fence = await harness.jsm.streams.getMessage(parking.stream.name, {
			seq: 1,
		});
		expect(fence?.header.has("Flume-Park-Fence")).toBe(true);
		const stored = await harness.jsm.streams.getMessage(parking.stream.name, {
			seq: 2,
		});
		if (!stored) throw new Error("missing confirmed parking record");
		const parked = DeadLetter.parse(stored.data);
		expect((await durable.info()).delivered.consumer_seq).toBe(7);
		expect(parked.body).toEqual(original.data);
		expect(parked.details).toMatchObject({
			deliveryCount: 6,
			handlerInvoked: false,
			source: { cause: "attempts-exhausted" },
		});
		expect((await durable.info()).ack_floor.stream_seq).toBe(1);
		expect(invoked).toBe(0);
		expect(probe.handlerInvocations).toEqual([]);
	} finally {
		await next.app.stop();
	}
}, 24000);

it.each(["handle stop", "broker close"])(
	"retains unused pull credit after %s and admits a late arrival in the replacement poll",
	async (stop) => {
		await using harness = await NatsHarness.start("shared", {
			idleHeartbeat: 500,
		});
		const sub = subscription();
		await harness.provision({ subscriptions: [sub] });
		const admission = new DeliveryAdmission();
		const first = await harness.startBroker({}, undefined, { admission });
		const initial = await harness.observePull(competingAddress(sub));
		const handle = await first.consume(sub, async (msg) => msg.ack());
		const old = (await initial[Symbol.asyncIterator]().next()).value;
		const closedAt = performance.now();
		if (stop === "broker close") await first.close();
		else await handle.stop();
		expect(admission.snapshot().slots).toBe(1);
		const newPulls = await harness.observePull(competingAddress(sub));
		const second = await harness.startBroker({}, undefined, { admission });
		const received = Promise.withResolvers<string>();
		await second.consume(sub, async (msg) => {
			await msg.ack();
			received.resolve(msg.id);
		});
		const current = (await newPulls[Symbol.asyncIterator]().next()).value;
		expect(performance.now() - closedAt).toBeGreaterThanOrEqual(995);
		expect(current.reply).not.toBe(old.reply);
		if (!current.reply)
			throw new Error("finite fetch has no native reply inbox");
		const replies = await harness.observeInbox(current.reply);
		try {
			const heartbeat = await replies[Symbol.asyncIterator]().next();
			expect(heartbeat.value?.headers?.code).toBe(100);
			await second.publish(sub.topic, Uint8Array.of(1));
			expect(await received.promise).toBe("1");
		} finally {
			replies.unsubscribe();
		}
	},
);

it("processes the same event after a dependency is unavailable for one second at defaults", async () => {
	await using harness = await NatsHarness.start();
	const sub = new Subscription({
		topic: new Topic(uniqueTopic()),
		name: "dependency",
		namespace: "service",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		handler: { async handle() {} },
	});
	const topology = await harness.provision({ subscriptions: [sub] });
	const probe = new FakeProbe();
	const app = new Flume({
		namespace: "service",
		broker: await harness.startBroker(),
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	const calls: { id: string; count: number; at: number }[] = [];
	app.on(topology.manifest.requireSubscription(sub), {
		async handle(event) {
			const at = performance.now();
			calls.push({ id: event.id, count: event.deliveryCount, at });
			if (at - calls[0].at < 1000)
				throw new Error("dependency temporarily unavailable");
		},
	});
	await app.start();
	try {
		await app.emit(sub.topic.name, new JsonRecord([["dependency", "test"]]));
		await waitFor(() => probe.processedCalls.length === 1, { timeout: 5000 });
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(calls[calls.length - 1].at - calls[0].at).toBeGreaterThanOrEqual(
			1000,
		);
		expect(new Set(calls.map((call) => call.id)).size).toBe(1);
		expect(calls.map((call) => call.count)).toEqual(calls.map((_, i) => i + 1));
		expect(probe.deadLetteredCalls).toHaveLength(0);
	} finally {
		await app.stop();
	}
}, 8000);
