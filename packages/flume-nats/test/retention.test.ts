import { expect, it } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Broker,
	DeadLetter,
	DeliveryMode,
	Envelope,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { DeliveryLedger } from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { NatsRetention, NatsSettlementEvidence } from "../src/nats-retention";
import { NatsHarness } from "./support/nats-harness";

function obligation(
	topic: Topic,
	name = "worker",
	retryDelay?: { initialMs: number; maximumMs: number },
) {
	return new Subscription({
		topic,
		name,
		namespace: "receipts",
		startFrom: "beginning",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		retryDelay,
		handler: { async handle() {} },
	});
}

it("releases only the captured prefix across two durables, preserving a held delivery and restoring reject-new capacity twice", async () => {
	const topic = new Topic("payments");
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const topology = await harness.provision({
		subscriptions: [obligation(topic, "account"), obligation(topic, "audit")],
		liveBytes: 3900,
		ackWaitMs: 30_000,
	});
	const original = topology.streamReceipt(topic);
	const broker = await harness.startBroker({}, undefined, { concurrency: 4 });
	const context = new AsyncLocalStorage<{
		stream: string;
		durable: string;
		sequence: number;
	}>();
	const recording: Broker = {
		get lifetime() {
			return broker.lifetime;
		},
		publishWindow: broker.publishWindow,
		publish: (...args) => broker.publish(...args),
		consume: (...args) => broker.consume(...args),
		prepare: (sub, deliver, signal) => {
			const member = topology.manifest.requireSubscription(sub);
			const receipt = topology.consumerReceipt(member);
			return broker.prepare(
				sub,
				(msg) =>
					context.run(
						{
							stream: original.created,
							durable: receipt.created,
							sequence: Number(msg.id),
						},
						() => deliver(msg),
					),
				signal,
			);
		},
	};
	const ledger = new DeliveryLedger();
	const codec = new JsonCodec();
	const app = ledger.instance({
		namespace: "receipts",
		broker: recording,
		codec,
		clock: new SystemClock(),
	});
	const dir = await mkdtemp(join(tmpdir(), "flume-nats-effects-"));
	const committed = join(dir, "payments.jsonl");
	const release = Promise.withResolvers<void>();
	const partition = topology.manifest.partition(topic);
	const destinations = new Map(
		partition.subscriptions.map((member) => {
			const receipt = topology.consumerReceipt(member);
			return [
				receipt.durable,
				app.subscribe(topic.name, member.name, {
					startFrom: "beginning",
					handler: {
						async handle(event) {
							if (
								typeof event.payload !== "object" ||
								!event.payload ||
								!("ledgerKey" in event.payload)
							)
								throw new Error("invalid payment");
							const key = event.payload.ledgerKey;
							if (member.name === "audit" && key === "two")
								await release.promise;
							const source = context.getStore();
							if (!source) throw new Error("missing received stream sequence");
							await appendFile(
								committed,
								`${JSON.stringify({ ...source, id: event.id, key })}\n`,
								{ flush: true },
							);
						},
					},
				}),
			] as const;
		}),
	);
	const evidence = {
		async confirmedThrough(range) {
			expect(range.stream).toEqual(original);
			expect(range.membershipRevision).toBe(7);
			const dest = destinations.get(range.consumer.durable);
			if (!dest) return;
			const rows = (await readFile(committed, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			for (
				let sequence = range.firstSequence;
				sequence <= range.lastSequence;
				sequence++
			) {
				const raw = await harness.jsm.streams.getMessage(original.stream, {
					seq: sequence,
				});
				if (!raw) return sequence - 1;
				const id = Envelope.parse(raw.data).id.key();
				const row = rows.find(
					(r) =>
						r.stream === original.created &&
						r.durable === range.consumer.created &&
						r.sequence === sequence &&
						r.id === id,
				);
				if (!row) return sequence - 1;
				ledger.observe({
					kind: "effect",
					destination: dest,
					key: row.key,
					recordId: id,
				});
				expect(ledger.counts(dest, row.key)).toEqual({
					deliveries: 1,
					effects: 1,
					parking: 0,
				});
			}
			return range.lastSequence;
		},
	} satisfies NatsSettlementEvidence;
	const retention = new NatsRetention(harness.jsm, topology, evidence);
	const emit = (key: string) =>
		app.emit(topic.name, key, {
			payload: new JsonRecord([
				["ledgerTopic", topic.name],
				["ledgerKey", key],
				["padding", "x".repeat(300)],
			]),
		});
	const info = async (name: string) => {
		const member = partition.subscriptions.find((m) => m.name === name);
		if (!member) throw new Error("missing test member");
		return topology.inspectConsumer(harness.jsm, member);
	};
	const state = async () =>
		(await harness.jsm.streams.info(original.stream)).state;
	try {
		await app.flume.start();
		for (const key of ["one", "two", "three"]) await emit(key);
		await waitFor(
			async () =>
				(await info("account")).ack_floor.stream_seq === 3 &&
				(await info("audit")).num_ack_pending === 1,
		);
		expect((await info("audit")).ack_floor.stream_seq).toBe(1);
		const one = await retention.inspectPurge(topic, 7);
		expect(one.beforeSequence).toBe(2);
		await expect(emit("refused-first")).rejects.toMatchObject({
			outcome: "rejected",
		});
		release.resolve();
		await waitFor(async () => (await info("audit")).ack_floor.stream_seq === 3);
		const proxy = await harness.proxy();
		await using control = await connect({
			servers: proxy.url,
			user: "shared",
			pass: "test",
			reconnect: false,
		});
		const remote = new NatsRetention(
			await jetstreamManager(control, { timeout: 250 }),
			topology,
			evidence,
		);
		const held = proxy.dropRepliesAfter(
			`$JS.API.STREAM.PURGE.${original.stream}`,
		);
		const lost = remote.purge(one).then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await Promise.race([
				held,
				lost.then((error) => {
					throw (
						error ??
						new Error("purge finished before its request reached the proxy")
					);
				}),
			]);
			await waitFor(async () => (await state()).first_seq === 2);
			expect(await lost).toBeInstanceOf(Error);
		} finally {
			proxy.resume();
		}
		expect(await state()).toMatchObject({ first_seq: 2, messages: 2 });
		expect(await retention.purge(JSON.parse(JSON.stringify(one)))).toEqual({
			through: 1,
		});
		await emit("four");
		await expect(emit("refused-second")).rejects.toMatchObject({
			outcome: "rejected",
		});
		await waitFor(
			async () =>
				(await info("account")).ack_floor.stream_seq === 4 &&
				(await info("audit")).ack_floor.stream_seq === 4,
		);
		const threeMore = await retention.inspectPurge(topic, 7);
		expect(await retention.purge(threeMore)).toEqual({ through: 4 });
		await emit("five");
		await waitFor(
			async () =>
				(await info("account")).ack_floor.stream_seq === 5 &&
				(await info("audit")).ack_floor.stream_seq === 5,
		);
		expect((await retention.inspectPurge(topic, 7)).beforeSequence).toBe(6);
		expect(await state()).toMatchObject({ first_seq: 5, messages: 1 });
		await ledger.verify({ within: 0 });
	} finally {
		release.resolve();
		try {
			await app.flume.stop();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

it.each(["TERM", "finite delivery limit"] as const)(
	"retains the original when %s advances the native floor without a handler effect",
	async (fault) => {
		const topic = new Topic("jobs");
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		const topology = await harness.provision({
			subscriptions: [obligation(topic)],
		});
		const [member] = topology.manifest.partition(topic).subscriptions;
		const { stream, durable } = topology.consumerReceipt(member);
		const broker = await harness.startBroker();
		for (const value of [1, 2, 3])
			await broker.publish(topic, Uint8Array.of(value));
		if (fault === "finite delivery limit")
			await harness.jsm.consumers.update(stream.stream, durable, {
				max_deliver: 1,
			});
		const native = await harness.js.consumers.get(stream.stream, durable);
		const next = async () => {
			const msg = await native.next({ expires: 1000 });
			if (!msg) throw new Error("expected native delivery");
			return msg;
		};
		const first = await next();
		expect(first.seq).toBe(1);
		if (fault === "TERM") first.term();
		else first.nak();
		for (const seq of [2, 3]) {
			const later = await next();
			expect(later.seq).toBe(seq);
			expect(await later.ackAck()).toBe(true);
		}
		const read = () => harness.jsm.consumers.info(stream.stream, durable);
		await waitFor(async () => (await read()).ack_floor.stream_seq === 3);
		const retention = new NatsRetention(harness.jsm, topology, {
			async confirmedThrough() {
				return undefined;
			},
		});
		if (fault === "finite delivery limit") {
			await expect(retention.inspectPurge(topic, 1)).rejects.toThrow();
		} else {
			const plan = await retention.inspectPurge(topic, 1);
			expect(plan.members[0]).toMatchObject({
				nativeFloor: 3,
				evidenceFloor: 0,
			});
			expect(await retention.purge(plan)).toEqual({ through: 0 });
		}
		expect(
			(await harness.jsm.streams.getMessage(stream.stream, { seq: 1 }))?.data,
		).toEqual(Uint8Array.of(1));
	},
);

it.each([true, false])(
	"requires independently readable parking before freeing a poisoned original (parking capacity available: %s)",
	async (space) => {
		const topic = new Topic("poison");
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		const sub = obligation(topic, "worker", { initialMs: 10, maximumMs: 20 });
		const topology = await harness.provision({
			subscriptions: [sub],
			parkingBytes: 32 * 1024,
			ackWaitMs: 30000,
		});
		const member = topology.manifest.requireSubscription(sub),
			stream = topology.streamReceipt(topic),
			parked = topology.streamReceipt(member.parking);
		const broker = await harness.startBroker();
		let filler = 0;
		if (!space) {
			const info = await topology.inspectStream(harness.jsm, member.parking);
			const subject = info.config.subjects[0];
			await harness.js.publish(subject, Uint8Array.of(0));
			const used = (await harness.jsm.streams.info(parked.stream)).state.bytes;
			await harness.js.publish(
				subject,
				new Uint8Array(info.config.max_bytes - 2 * used),
			);
			filler = 2;
		}
		const ledger = new DeliveryLedger();
		const app = ledger.instance({
			broker,
			namespace: "receipts",
			codec: new JsonCodec(),
			clock: new SystemClock(),
		});
		const dest = app.subscribe(topic.name, sub.name, {
			retryDelay: sub.retryDelay,
			startFrom: "beginning",
			handler: {
				async handle() {
					throw new Error("unusable payment");
				},
			},
		});
		const storage = () => harness.jsm.streams.info(parked.stream);
		const retained = async () =>
			harness.jsm.streams.getMessage(stream.stream, { seq: 1 });
		const retention = new NatsRetention(harness.jsm, topology, {
			async confirmedThrough(range) {
				expect(range.consumer).toEqual(topology.consumerReceipt(member));
				expect([range.firstSequence, range.lastSequence]).toEqual([1, 1]);
				const original = await retained();
				const { state } = await storage();
				if (!original || state.messages !== 1) return;
				const copy = await harness.jsm.streams.getMessage(parked.stream, {
					seq: state.first_seq,
				});
				if (!copy) return;
				const dead = DeadLetter.parse(copy.data);
				expect(dead.body).toEqual(original.data);
				expect(dead.originalId).toBe(Envelope.parse(original.data).id.key());
				expect(dead.details.destination).toBe(member.parking.key());
				ledger.observe({
					kind: "parking",
					destination: dest,
					key: "bad",
					recordId: `${parked.created}/${copy.seq}`,
				});
				expect(ledger.counts(dest, "bad")).toMatchObject({
					effects: 0,
					parking: 1,
				});
				return 1;
			},
		});
		await app.flume.start();
		try {
			await app.emit(topic.name, "bad", { allowRedelivery: true });
			if (space) {
				await waitFor(
					async () =>
						(await topology.inspectConsumer(harness.jsm, member)).ack_floor
							.stream_seq === 1,
				);
				const decision = await retention.inspectPurge(topic, 3);
				expect(await retention.purge(decision)).toEqual({ through: 1 });
				expect((await storage()).state.messages).toBe(1);
				await ledger.verify({ within: 0 });
			} else {
				await waitFor(() => harness.probe.deliveryFailures.length > 0);
				expect(harness.probe.deliveryFailures[0]).toMatchObject({
					name: "PublishOutcomeError",
					message: "publish outcome: rejected",
				});
				expect((await storage()).state.messages).toBe(filler);
				expect(
					(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
				).toBe(1);
				expect(
					await retention.purge(await retention.inspectPurge(topic, 3)),
				).toEqual({ through: 0 });
				expect((await retained())?.seq).toBe(1);
				expect(ledger.counts(dest, "bad")).toMatchObject({
					effects: 0,
					parking: 0,
				});
			}
		} finally {
			await app.flume.stop();
		}
	},
);

it("refuses the old plan if a registered durable disappears and a foreign durable keeps the count unchanged", async () => {
	const topic = new Topic("membership");
	await using owner = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const topology = await owner.provision({
		subscriptions: [obligation(topic, "first"), obligation(topic, "second")],
	});
	const retention = new NatsRetention(owner.jsm, topology, {
		async confirmedThrough() {
			return undefined;
		},
	});
	const broker = await owner.startBroker();
	await broker.publish(topic, Uint8Array.of(1));
	const plan = await retention.inspectPurge(topic, 2);
	const first = plan.members[0].consumer;
	const config = (
		await owner.jsm.consumers.info(first.stream.stream, first.durable)
	).config;
	await owner.jsm.consumers.delete(first.stream.stream, first.durable);
	await owner.jsm.consumers.add(first.stream.stream, {
		...config,
		name: "outsider",
		durable_name: "outsider",
	});
	expect(
		(await owner.jsm.streams.info(first.stream.stream)).state.consumer_count,
	).toBe(2);
	await expect(retention.purge(plan)).rejects.toMatchObject({
		name: "TopologyMismatchError",
	});
	expect(
		(await owner.jsm.streams.getMessage(first.stream.stream, { seq: 1 }))?.data,
	).toEqual(Uint8Array.of(1));
});
