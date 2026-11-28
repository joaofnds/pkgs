import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { connect } from "@nats-io/transport-node";
import {
	addressFor,
	consumerAddressFor,
	subjectFor,
} from "../src/nats-address";
import { socketOf } from "../src/nats-dial";
import { NatsSession } from "../src/nats-session";
import { NATS_URL, NatsHarness } from "./support/nats-harness";

const encode = (value: string) => new TextEncoder().encode(value);

describe("JetStream publish admission", () => {
	it("keeps the timed-out window charged while replies are held and drains it on recovery", async () => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", { generation });
		const topic = new Topic("orders");
		const { stream } = addressFor(topic, generation);
		await harness.provision({ topics: [topic] });
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{ servers: proxy.url },
			undefined,
			{
				transport: { publish: { maxCount: 2, timeoutMs: 200 } },
			},
		);
		await broker.publish(topic, encode("ready"));
		await waitFor(() => broker.publishWindow.snapshot().count === 0);
		proxy.stallOn("hold-writes");

		const outcomes = await Promise.allSettled(
			Array.from({ length: 10 }, () =>
				broker.publish(topic, encode("hold-writes")),
			),
		);
		const failures = outcomes.map(
			(result) => result.status === "rejected" && result.reason.outcome,
		);
		expect(failures.filter((outcome) => outcome === "unknown")).toHaveLength(2);
		expect(failures.filter((outcome) => outcome === "refused")).toHaveLength(8);
		expect(broker.publishWindow.snapshot().count).toBe(2);
		expect(broker.publishWindow.snapshot().bytes).toBeGreaterThan(
			4 * encode("hold-writes").length,
		);
		// Copying a detached view throws. Capacity refusal must precede that copy.
		const detached = new Uint8Array(1);
		structuredClone(detached.buffer, { transfer: [detached.buffer] });
		await expect(broker.publish(topic, detached)).rejects.toMatchObject({
			outcome: "refused",
			reason: "capacity",
		});
		await expect(broker.publish(topic, encode("excess"))).rejects.toMatchObject(
			{ outcome: "refused" },
		);
		expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
			1,
		);

		proxy.resume();
		await waitFor(() => broker.publishWindow.snapshot().count === 0);
		await broker.publish(topic, encode("restored"));
		expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
			4,
		);
	});

	it("returns unknown for a stored record whose reply was lost and retains a fresh retry after purge", async () => {
		const generation = uniqueTopic();
		const topic = new Topic("orders");
		const { stream } = addressFor(topic, generation);
		await using harness = await NatsHarness.start("shared", { generation });
		await harness.provision({ topics: [topic] });
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{ servers: proxy.url },
			undefined,
			{ transport: { publish: { maxCount: 1, timeoutMs: 200 } } },
		);
		await broker.publish(topic, encode("ready"));
		await waitFor(() => broker.publishWindow.snapshot().count === 0);
		const replyLost = proxy.dropRepliesAfter("durable-outbox-id");
		const flume = new Flume({
			broker,
			namespace: "orders-service",
			probe: new FakeProbe(),
			clock: new SystemClock(),
			codec: new JsonCodec(),
		});
		const id = { producer: "orders-service", value: "durable-outbox-id" };
		const submission = flume.emit(topic.name, "payload", { id: id.value });

		await replyLost;
		await expect(submission).rejects.toMatchObject({
			outcome: "unknown",
			eventId: id,
		});
		const record = await harness.jsm.streams.getMessage(stream.name, {
			last_by_subj: subjectFor(topic, generation),
		});
		if (!record) throw new Error("stored publish missing");
		expect(Envelope.parse(record.data).id).toMatchObject(id);
		await harness.jsm.streams.purge(stream.name);
		proxy.sever();
		await waitFor(() => harness.probe.reconnectedCount > 0);

		await flume.emit(topic.name, "payload", { id: id.value });
		const stored = await harness.jsm.streams.getMessage(stream.name, {
			last_by_subj: subjectFor(topic, generation),
		});
		if (!stored) throw new Error("retried publish missing");
		expect(Envelope.parse(stored.data).id).toMatchObject(id);
		expect(stored.seq).toBeGreaterThan(record.seq);
		expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
			1,
		);
	});

	it("reports reject-new capacity and preserves the earlier record", async () => {
		const generation = uniqueTopic();
		const topic = new Topic("jobs");
		const { stream } = addressFor(topic, generation);
		await using harness = await NatsHarness.start("shared", { generation });
		await harness.provision({ topics: [topic], liveBytes: 1024 });
		const broker = await harness.startBroker();
		await broker.publish(topic, encode("original"));

		await expect(
			broker.publish(topic, new Uint8Array(1024)),
		).rejects.toMatchObject({ outcome: "rejected", cause: { code: 10077 } });

		expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
			1,
		);
		expect(
			(
				await harness.jsm.streams.getMessage(stream.name, {
					last_by_subj: subjectFor(topic, generation),
				})
			)?.data,
		).toEqual(encode("original"));
	});

	it("rejects a subject that now belongs to a different stream", async () => {
		const generation = uniqueTopic();
		const topic = new Topic("jobs");
		const { stream } = addressFor(topic, generation);
		await using harness = await NatsHarness.start("shared", { generation });
		await harness.provision({ topics: [topic] });
		const broker = await harness.startBroker();
		await broker.publish(topic, encode("before"));
		await harness.jsm.streams.delete(stream.name);
		const replacement = `${stream.name}_replacement`;
		await harness.jsm.streams.add({
			name: replacement,
			subjects: [subjectFor(topic, generation)],
		});

		await expect(broker.publish(topic, encode("after"))).rejects.toMatchObject({
			outcome: "rejected",
			cause: { code: 10060 },
		});
		expect((await harness.jsm.streams.info(replacement)).state.messages).toBe(
			0,
		);
	});

	it("allows a confirmed acknowledgement while the entire publish window is reserved", async () => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", { generation });
		const topic = new Topic("orders");
		const { stream } = addressFor(topic, generation);
		const blocked = new Topic("delayed");
		const sub = new Subscription({
			topic,
			name: "worker",
			delivery: DeliveryMode.Competing,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await harness.provision({ subscriptions: [sub], topics: [blocked] });
		const broker = await harness.startBroker({}, undefined, {
			transport: {
				publish: { maxCount: 1, timeoutMs: 1000 },
				settlement: { maxCount: 1 },
			},
		});
		const delivery = Promise.withResolvers<DeliveredMessage>();
		await broker.consume(sub, async (msg) => delivery.resolve(msg));
		await broker.publish(topic, encode("arrived"));
		const message = await delivery.promise;
		await waitFor(() => broker.publishWindow.snapshot().count === 0);

		// This subscriber receives the second request and withholds its reply.
		// All other messages, including the settlement confirmation, pass normally.
		await using observer = await connect({ servers: NATS_URL });
		await broker.publish(blocked, encode("preflight"));
		await harness.jsm.streams.delete(
			addressFor(blocked, generation).stream.name,
		);
		const offered = Promise.withResolvers<void>();
		observer.subscribe(subjectFor(blocked, generation), {
			max: 1,
			callback: () => offered.resolve(),
		});
		await observer.flush();

		const pending = broker
			.publish(blocked, encode("full"))
			.catch((error: unknown) => error);
		await offered.promise;
		await expect(broker.publish(topic, encode("excess"))).rejects.toMatchObject(
			{ outcome: "refused" },
		);

		await message.ack();

		expect(broker.publishWindow.snapshot().count).toBe(1);
		const { durable } = consumerAddressFor(sub, generation, "unused");
		expect(
			(await harness.jsm.consumers.info(stream.name, durable)).num_ack_pending,
		).toBe(0);
		expect(await pending).toMatchObject({ outcome: "unknown" });
	});
	it("settles a sustained backlog with all sixteen handler and settlement slots in use", async () => {
		const generation = uniqueTopic();
		const topic = new Topic("orders");
		const { stream } = addressFor(topic, generation);
		await using harness = await NatsHarness.start("shared", { generation });
		const sub = new Subscription({
			topic,
			name: "workers",
			startFrom: "beginning",
			delivery: DeliveryMode.Competing,
			retry: new RetryPolicy({ maxAttempts: 2 }),
			handler: { async handle() {} },
		});
		await harness.provision({ subscriptions: [sub] });
		const subject = subjectFor(topic, generation);
		for (let batch = 0; batch < 8; batch++)
			await Promise.all(
				Array.from({ length: 64 }, () =>
					harness.js.publish(subject, Uint8Array.of(42)),
				),
			);
		const broker = await harness.startBroker({}, undefined, {
			concurrency: 16,
		});
		const failures: unknown[] = [];
		let settled = 0;
		let active = 0;
		let peak = 0;
		const full = Promise.withResolvers<void>();
		await broker.consume(sub, async (message) => {
			active++;
			peak = Math.max(active, peak);
			if (active === 16) full.resolve();
			try {
				await full.promise;
				await message.ack();
				settled++;
			} catch (cause) {
				failures.push(cause);
			} finally {
				active--;
			}
		});

		await waitFor(() => settled + failures.length >= 512);

		expect(failures).toEqual([]);
		expect(settled).toBe(512);
		expect(peak).toBe(16);
		const { durable } = consumerAddressFor(sub, generation, "unused");
		expect(
			await harness.jsm.consumers.info(stream.name, durable),
		).toMatchObject({
			num_ack_pending: 0,
			num_pending: 0,
			num_redelivered: 0,
			ack_floor: { stream_seq: 512 },
		});
	});
});

it("reports an actual positive reply processed after its absolute deadline as unknown", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const topic = new Topic("orders");
	await harness.provision({ topics: [topic] });
	const broker = await harness.startBroker({}, undefined, {
		transport: { publish: { timeoutMs: 100 } },
	});
	await broker.publish(topic, encode("warmup"));
	const session = Reflect.get(broker, "connection") as NatsSession;
	const socket = socketOf(session.nc);
	if (!socket) throw new Error("missing native connection");
	let delayed = false;
	const marker = '"seq":2';
	let suffix = "";
	const hold = (data: Buffer) => {
		const chunk = suffix + data.toString();
		suffix = chunk.slice(-(marker.length - 1));
		if (delayed || !chunk.includes(marker)) return;
		delayed = true;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 130);
	};
	socket.prependListener("data", hold);
	try {
		await expect(broker.publish(topic, encode("late"))).rejects.toMatchObject({
			outcome: "unknown",
		});
		expect(delayed).toBe(true);
		expect(
			(
				await harness.jsm.streams.info(
					addressFor(topic, generation).stream.name,
				)
			).state.messages,
		).toBe(2);
	} finally {
		socket.off("data", hold);
	}
});
