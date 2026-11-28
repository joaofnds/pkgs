import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	ManagedReplacementOptions,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { DeliverPolicy, JetStreamApiCodes } from "@nats-io/jetstream";
import { NatsStreamsBroker } from "../src";
import { ensureConsumer, ensureStream } from "../src/jetstream-topology";
import { consumerAddressFor, streamFor } from "../src/nats-address";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { ReloadableNats } from "./support/reloadable-nats";

function subscriber(name: string): Subscription {
	return new Subscription({
		name,
		topic: new Topic(name),
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 2 }),
		handler: { async handle() {} },
	});
}
async function provision(
	harness: NatsHarness,
	generation: string,
	subscriptions: Subscription[],
): Promise<void> {
	await ensureStream(harness.jsm, streamFor(generation));
	for (const sub of subscriptions)
		await ensureConsumer(
			harness.jsm,
			consumerAddressFor(sub, generation, "unused"),
			{
				ackWaitMs: 2000,
				maxAttempts: 2,
				startPolicy: DeliverPolicy.New,
			},
		);
}

describe("NATS managed replacement", () => {
	it.each([
		{ label: "inherited timing", policy: {}, minimum: 500 },
		{
			label: "an initial interval override",
			policy: { initialMs: 3000 },
			minimum: 1500,
		},
	] satisfies {
		label: string;
		policy: ManagedReplacementOptions;
		minimum: number;
	}[])(
		"restores two preprovisioned durables with one replacement and $label",
		async ({ policy, minimum }) => {
			const generation = uniqueTopic();
			await using harness = await NatsHarness.start("shared", { generation });
			const first = subscriber("orders"),
				second = subscriber("refunds");
			await provision(harness, generation, [first, second]);
			const dials: number[] = [];
			const proxy = await harness.proxy(() => dials.push(performance.now()));
			const broker = await harness.startBroker(
				{ servers: proxy.url, reconnect: false },
				undefined,
				{ managedReplacement: policy },
			);
			const received: number[] = [];
			const a = await broker.consume(first, async (message) => {
				received.push(message.body[0]);
				await message.ack();
			});
			const b = await broker.consume(second, async (message) => {
				received.push(message.body[0]);
				await message.ack();
			});
			const before = [a.lifetime, b.lifetime, broker.lifetime];
			const cut = performance.now();

			proxy.sever();
			await waitFor(() => harness.probe.reconnectedCount === 1);
			await broker.publish(first.topic, Uint8Array.of(1));
			await broker.publish(second.topic, Uint8Array.of(2));
			await waitFor(() => received.length === 2);
			expect(received.toSorted()).toEqual([1, 2]);
			expect(dials).toHaveLength(2);
			expect(dials[1] - cut).toBeGreaterThanOrEqual(minimum - 5);
			for (const lifetime of before)
				expect(lifetime.state.status).toBe("running");
		},
	);

	it("leaves a deleted durable missing while restoring its healthy sibling", async () => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", { generation });
		const lost = subscriber("lost"),
			healthy = subscriber("intact");
		await provision(harness, generation, [lost, healthy]);
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			undefined,
			{ managedReplacement: { initialMs: 400 } },
		);
		const a = await broker.consume(lost, async (msg) => msg.ack());
		const b = await broker.consume(healthy, async (msg) => msg.ack());
		const address = consumerAddressFor(lost, generation, "unused");
		proxy.sever();
		await harness.jsm.consumers.delete(address.stream.name, address.durable);

		expect(await a.lifetime.terminal).toMatchObject({
			scope: "subscription",
			reason: "missing-topology",
		});
		await waitFor(() => b.lifetime.state.status === "running");
		await expect(
			harness.jsm.consumers.info(address.stream.name, address.durable),
		).rejects.toMatchObject({ code: JetStreamApiCodes.ConsumerNotFound });
	});

	it("counts failed native server selections and waits through the selected server's cooldown", async () => {
		await using harness = await NatsHarness.start();
		const dials: number[] = [];
		const proxy = await harness.proxy(() => dials.push(performance.now()));
		let waits = 0;
		const broker = await harness.startBroker({
			servers: proxy.url,
			maxReconnectAttempts: 2,
			resolve: false,
			reconnectDelayHandler: () => {
				waits++;
				return 260 + (waits % 3) * 15;
			},
		});
		proxy.refuseNew();
		proxy.sever();

		await broker.lifetime.terminal;
		expect(dials).toHaveLength(3);
		expect(waits).toBeGreaterThan(dials.length);
		expect(dials[2] - dials[1]).toBeGreaterThanOrEqual(245);
	});

	it("cancels a queued replacement on broker shutdown", async () => {
		await using harness = await NatsHarness.start();
		const dials: number[] = [];
		const proxy = await harness.proxy(() => dials.push(performance.now()));
		const broker = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			undefined,
			{ managedReplacement: { initialMs: 500 } },
		);
		proxy.sever();
		await waitFor(() => broker.lifetime.state.status === "stalled");
		await broker.close();
		await Bun.sleep(510);
		expect(dials).toHaveLength(1);
		expect(broker.lifetime.state.status).toBe("stopped");
	});
});

it("ends native reconnect after an asynchronous invalid delay without opening another socket", async () => {
	await using harness = await NatsHarness.start();
	const dials: number[] = [];
	const proxy = await harness.proxy(() => dials.push(performance.now()));
	let invalid = false;
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnectDelayHandler: (): number => {
			if (invalid) {
				// @ts-expect-error exercising a JavaScript callback
				return Promise.reject(new Error("unavailable delay"));
			}
			return 250;
		},
	});
	invalid = true;
	proxy.refuseNew();
	proxy.sever();

	expect(await broker.lifetime.terminal).toMatchObject({ status: "terminal" });
	expect(dials).toHaveLength(1);
});

it("isolates acknowledgement-policy drift while an intact sibling resumes", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const drift = subscriber("drift"),
		healthy = subscriber("healthy");
	await provision(harness, generation, [drift, healthy]);
	const proxy = await harness.proxy();
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: { initialMs: 400 } },
	);
	const bad = await broker.consume(drift, async (msg) => msg.ack());
	const delivered = Promise.withResolvers<void>();
	const good = await broker.consume(healthy, async (msg) => {
		await msg.ack();
		delivered.resolve();
	});
	const address = consumerAddressFor(drift, generation, "unused");
	const wrong = 9e9;
	proxy.sever();
	await harness.jsm.consumers.update(address.stream.name, address.durable, {
		ack_wait: wrong,
	});

	expect(await bad.lifetime.terminal).toMatchObject({
		scope: "subscription",
		reason: "refused",
	});
	await broker.publish(healthy.topic, Uint8Array.of(1));
	await delivered.promise;
	expect(good.lifetime.state.status).toBe("running");
	expect(
		(await harness.jsm.consumers.info(address.stream.name, address.durable))
			.config.ack_wait,
	).toBe(wrong);
});

it("refuses activation after stopping a prepared managed consumer", async () => {
	await using harness = await NatsHarness.start();
	const broker = await harness.startBroker({}, undefined, {
		managedReplacement: {},
	});
	const handle = await broker.prepare(subscriber(uniqueTopic()), async (msg) =>
		msg.ack(),
	);
	await handle.stop();

	await expect(handle.activate()).rejects.toThrow();
});

it("restores a live subscription when a previously used parking stream disappeared", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const healthy = subscriber("healthy");
	await provision(harness, generation, [healthy]);
	const proxy = await harness.proxy();
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: { initialMs: 400 } },
	);
	const received = Promise.withResolvers<void>();
	await broker.consume(healthy, async (msg) => {
		await msg.ack();
		received.resolve();
	});
	await broker.publish(healthy.parkingTopic(), Uint8Array.of(1));
	proxy.sever();
	const parking = streamFor(generation, "parking").name;
	await harness.jsm.streams.delete(parking);

	await waitFor(() => harness.probe.reconnectedCount === 1);
	await broker.publish(healthy.topic, Uint8Array.of(2));
	await received.promise;
	await expect(harness.jsm.streams.info(parking)).rejects.toMatchObject({
		code: JetStreamApiCodes.StreamNotFound,
	});
});

it("bounds refused managed replacement starts at five physical TCP dials", async () => {
	await using harness = await NatsHarness.start();
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false, resolve: false },
		undefined,
		{
			managedReplacement: {
				initialMs: 20,
				maximumMs: 50,
				attemptTimeoutMs: 250,
			},
		},
	);
	proxy.refuseNew();
	proxy.sever();

	expect(await broker.lifetime.terminal).toMatchObject({
		status: "terminal",
		reason: "exhausted",
	});
	expect(dials).toBe(6);
});

it.each([
	{ label: "default TCP", overrides: {}, lower: 2000, upper: 3000, tls: false },
	{ label: "default TLS", overrides: {}, lower: 2000, upper: 4000, tls: true },
	{
		label: "overridden TCP",
		tls: false,
		overrides: { reconnectTimeWait: 400, reconnectJitter: 50 },
		lower: 400,
		upper: 450,
	},
])(
	"observes actual failed server dial spacing for $label timing",
	async ({ overrides, lower, upper, tls }) => {
		await using server = tls
			? await ReloadableNats.start({ tls: true })
			: undefined;
		const dials: number[] = [];
		const proxy = await FaultProxy.start(server?.url ?? NATS_URL, () =>
			dials.push(performance.now()),
		);
		const broker = new NatsStreamsBroker({
			nats: {
				servers: proxy.url,
				user: "shared",
				pass: "test",
				maxReconnectAttempts: 2,
				resolve: false,
				tls: server?.tls,
				...overrides,
			},
		});
		try {
			await broker.connect();
			proxy.refuseNew();
			proxy.sever();

			await broker.lifetime.terminal;
			expect(dials).toHaveLength(3);
			const interval = dials[2] - dials[1];
			expect(interval).toBeGreaterThanOrEqual(lower - 10);
			expect(interval).toBeLessThan(upper + 250);
		} finally {
			try {
				await broker.close();
			} finally {
				proxy.close();
			}
		}
	},
);

it("keeps activation pending while a replacement is detached and rejects it when stopped", async () => {
	await using harness = await NatsHarness.start();
	const proxy = await harness.proxy();
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: { initialMs: 1000 } },
	);
	const handle = await broker.prepare(subscriber(uniqueTopic()), async (msg) =>
		msg.ack(),
	);
	proxy.sever();
	await waitFor(() => handle.lifetime.state.status === "stalled");
	let finished = false;
	const outcome = handle.activate().then(
		() => {
			finished = true;
			return "success";
		},
		() => {
			finished = true;
			return "failed";
		},
	);
	await Bun.sleep(25);
	expect(finished).toBe(false);
	await handle.stop();
	expect(await outcome).toBe("failed");
});
