import { expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveryMode,
	Flume,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { DiscardPolicy, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { NatsTopology, NatsTopologyAdmin } from "../src";
import { addressFor, natsReplayAddress } from "../src/nats-address";
import { NATS_URL, NatsHarness } from "./support/nats-harness";

it("maps each entitlement to a distinct exact-subject stream", () => {
	const first = addressFor(new Topic("jobs"), "partition");
	const second = addressFor(new Topic("billing"), "partition");

	expect(first.stream.name).not.toBe(second.stream.name);
});

it("retries enrollment at its captured tail and reattaches without resetting the pending record", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const manifest = new TopologyManifest({
		generation,
		topics: [{ name: "jobs", subscriptions: [{ name: "worker" }] }],
	});
	const [partition] = manifest.topics,
		[member] = partition.subscriptions;
	const options = {
		profile: "single-node-test",
		liveBytes: 1_048_576,
		parkingBytes: 1_048_576,
		ackWaitMs: 30000,
	} as const;
	const admin = new NatsTopologyAdmin(harness.jsm, manifest, options);
	const stream = await admin.createStream(partition.topic, "stream-operation");
	const parking = await admin.createStream(member.parking, "parking-operation");
	const control = await admin.createStream(
		member.parking,
		"control-operation",
		"control",
	);
	const { subject } = addressFor(partition.topic, generation);
	await harness.js.publish(subject, "old");
	const intent = await admin.enrollmentIntent(
		member,
		stream,
		"enroll-operation",
	);
	expect(intent.startSequence).toBe(2);
	const proxy = await harness.proxy();
	await using filtered = await connect({
		servers: proxy.url,
		user: "shared",
		pass: "test",
		reconnect: false,
	});
	const observed = new NatsTopologyAdmin(
		await jetstreamManager(filtered, { timeout: 180 }),
		manifest,
		options,
	);
	const withheld = proxy.dropRepliesAfter(
		`$JS.API.CONSUMER.CREATE.${stream.stream}.${intent.durable}`,
	);
	const unknown = observed.createConsumer(member, intent).then(
		() => undefined,
		(error: unknown) => error,
	);
	await withheld;
	await harness.js.publish(subject, "between");
	expect(await unknown).toBeInstanceOf(Error);
	const committed = await harness.jsm.consumers.info(
		stream.stream,
		intent.durable,
	);
	expect(committed.config.opt_start_seq).toBe(2);
	proxy.resume();
	const receipt = await admin.createConsumer(member, intent);
	expect(receipt.created).toBe(committed.created);
	const replay = await admin.createStream(
		member.parking,
		"replay-operation",
		"replay",
	);
	const replayIntent = await admin.enrollmentIntent(
		member,
		replay,
		"replay-enrollment",
	);
	const replayConsumer = await admin.createConsumer(member, replayIntent);
	const topology = new NatsTopology(
		manifest,
		{
			streams: [stream, parking, replay, control],
			consumers: [receipt, replayConsumer],
		},
		options,
	);
	const sub = new Subscription({
		name: member.name,
		topic: partition.topic,
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
	const broker = await harness.startBroker({}, undefined, {
		topology,
		ackWait: 30000,
	});
	const first = Promise.withResolvers<string>();
	await broker.consume(sub, async (msg) => {
		await msg.nack(500);
		first.resolve(msg.id);
	});
	expect(await first.promise).toBe("2");
	await broker.close();
	const later = await harness.startBroker({}, undefined, {
		topology,
		ackWait: 30000,
	});
	const redelivered = Promise.withResolvers<[string, number]>();
	await later.consume(sub, async (msg) => {
		await msg.ack();
		redelivered.resolve([msg.id, msg.deliveryCount]);
	});
	expect(await redelivered.promise).toEqual(["2", 2]);
	expect(
		(await harness.jsm.consumers.info(stream.stream, intent.durable)).ack_floor
			.stream_seq,
	).toBe(2);
});

it("keeps a live writer on the registered stream while its credential rejects administrative mutations", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: "authority",
	});
	const topic = new Topic("jobs");
	const sub = new Subscription({
		topic,
		name: "worker",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		handler: { async handle() {} },
	});
	const topology = await harness.provision({ subscriptions: [sub] });
	const nats = {
		servers: NATS_URL,
		user: "runtime",
		pass: "test",
		inboxPrefix: "_INBOX.runtime",
	};
	const broker = await harness.startBroker(nats);
	const received = Promise.withResolvers<string>();
	await broker.consume(sub, async (m) => {
		await m.ack();
		received.resolve(m.id);
	});
	await broker.publish(topic, Uint8Array.of(8));
	expect(await received.promise).toBe("1");
	await using raw = await connect(nats);
	const limited = await jetstreamManager(raw, { timeout: 300 });
	const replay = natsReplayAddress(
		topology.manifest.requireSubscription(sub),
		topology.manifest.generation,
	);
	await expect(
		raw.request(replay.subject, Uint8Array.of(42), { timeout: 300 }),
	).rejects.toMatchObject({
		cause: { name: "PermissionViolationError", subject: replay.subject },
	});
	expect(
		(await harness.jsm.streams.info(replay.stream.name)).state.messages,
	).toBe(0);
	const physical = addressFor(topic, "authority").stream.name;
	const original = await topology.inspectStream(harness.jsm, topic);
	await expect(
		limited.streams.update(physical, { discard: DiscardPolicy.Old }),
	).rejects.toThrow();
	await expect(limited.streams.delete(physical)).rejects.toThrow();
	await expect(
		limited.streams.add({
			name: "not_authorized",
			subjects: ["never.provision"],
		}),
	).rejects.toThrow();
	await expect(
		limited.consumers.update(
			physical,
			"competing_6_am9icw_7_default_8_d29ya2Vy",
			{ max_deliver: 1 },
		),
	).rejects.toThrow();
	const still = await topology.inspectStream(harness.jsm, topic);
	expect(still.created).toBe(original.created);
	expect(still.config.discard).toBe(DiscardPolicy.New);
	await broker.publish(topic, Uint8Array.of(9));
	expect(
		(await harness.jsm.streams.getMessage(physical, { seq: 2 }))?.data,
	).toEqual(Uint8Array.of(9));
});

it.each(["transform", "retention", "backoff", "missing"] as const)(
	"refuses a provisioned %s drift before accepting a handler",
	async (fault) => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", { generation });
		const topic = new Topic("orders");
		const sub = new Subscription({
			topic,
			name: "worker",
			delivery: DeliveryMode.Competing,
			retry: new RetryPolicy({ maxAttempts: 5 }),
			handler: { async handle() {} },
		});
		const topology = await harness.provision({ subscriptions: [sub] });
		const { stream, subject } = addressFor(topic, generation);
		const member = topology.manifest.requireSubscription(sub);
		const ci = await topology.inspectConsumer(harness.jsm, member);
		if (fault === "transform")
			await harness.jsm.streams.update(stream.name, {
				subject_transform: { src: subject, dest: "misrouted" },
			});
		if (fault === "retention")
			await harness.jsm.streams.update(stream.name, {
				max_age: 600_000_000_000,
			});
		if (fault === "backoff")
			await harness.jsm.consumers.update(stream.name, ci.name, {
				backoff: [2_000_000_000],
			});
		if (fault === "missing") await harness.jsm.streams.delete(stream.name);
		const broker = await harness.startBroker();
		let entered = 0;
		await expect(
			broker.consume(sub, async () => {
				entered++;
			}),
		).rejects.toThrow();
		if (fault !== "backoff")
			await expect(
				broker.publish(topic, Uint8Array.of(1)),
			).rejects.toMatchObject({ outcome: "refused" });
		expect(entered).toBe(0);
		if (fault === "missing")
			await expect(
				harness.jsm.streams.info(stream.name),
			).rejects.toHaveProperty("code", 10059);
		else
			expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
				0,
			);
	},
);

it("rechecks all registered consumers after a reconnect with one reserved control credit", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const topic = new Topic("shared");
	const subscribers = ["one", "two", "three", "four"].map(
		(name) =>
			new Subscription({
				topic,
				name,
				delivery: DeliveryMode.Competing,
				retry: new RetryPolicy({ maxAttempts: 5 }),
				handler: { async handle() {} },
			}),
	);
	await harness.provision({ subscriptions: subscribers });
	const proxy = await harness.proxy();
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnectTimeWait: 250, reconnectJitter: 1 },
		undefined,
		{ transport: { settlement: { maxCount: 1 } } },
	);
	const received = new Set<string>();
	const handles: RunningConsumer[] = [];
	for (const sub of subscribers) {
		handles.push(
			await broker.consume(sub, async () => {
				received.add(sub.name);
			}),
		);
	}
	proxy.sever();
	await waitFor(() => harness.probe.reconnectedCount === 1);
	await broker.publish(topic, Uint8Array.of(42));
	await waitFor(
		() => {
			for (const h of handles)
				if (h.lifetime.state.status === "terminal")
					throw new Error(
						JSON.stringify(h.lifetime.state, [
							"status",
							"reason",
							"name",
							"message",
							"cause",
						]),
					);
			return received.size === subscribers.length;
		},
		{ timeout: 2500 },
	);
	expect(handles.map((h) => h.lifetime.state.status)).toEqual([
		"running",
		"running",
		"running",
		"running",
	]);
});

it("takes a stable broadcast identity from the facade declaration and parks to that member's stream", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const sub = new Subscription({
		topic: new Topic("copy"),
		name: "inbox",
		namespace: "stable",
		instanceId: "london",
		delivery: DeliveryMode.Broadcast,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		handler: { async handle() {} },
	});
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const probe = new FakeProbe();
	const make = async (instanceId?: string) =>
		new Flume({
			namespace: "stable",
			broker: await harness.startBroker({}, undefined, { instanceId }),
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
	const app = await make();
	app.on(member, {
		async handle() {
			throw new Error("park this copy");
		},
	});
	await app.start();
	try {
		await app.emit("copy", new JsonRecord([["source", "london"]]));
		await waitFor(() => probe.deadLetteredCalls.length === 1);
		expect(probe.deadLetteredCalls[0].msg.instanceId).toBe("london");
		const parking = topology.streamReceipt(member.parking);
		const stored = await harness.jsm.streams.getMessage(parking.stream, {
			seq: 1,
		});
		if (!stored) throw new Error("expected parked broadcast copy");
		expect(DeadLetter.parse(stored.data).details.destination).toBe(
			member.parking.key(),
		);
	} finally {
		await app.stop();
	}
	const conflicting = await make("paris");
	conflicting.on(member, { async handle() {} });
	await expect(conflicting.start()).rejects.toThrow();
	await conflicting.stop();
});

it("refuses enrollment of an otherwise identical member from a different manifest revision", async () => {
	const generation = uniqueTopic();
	await using owner = await NatsHarness.start("shared", { generation });
	const row = { name: "jobs", subscriptions: [{ name: "worker" }] };
	const active = new TopologyManifest({ generation, topics: [row] });
	const stale = new TopologyManifest({
		generation,
		topics: [row, { name: "extra", subscriptions: [] }],
	});
	const admin = new NatsTopologyAdmin(owner.jsm, active, {
		profile: "single-node-test",
	});
	const stream = await admin.createStream(
		active.topics[0].topic,
		crypto.randomUUID(),
	);
	await expect(
		admin.enrollmentIntent(
			stale.partition(active.topics[0].topic).subscriptions[0],
			stream,
			crypto.randomUUID(),
		),
	).rejects.toMatchObject({ name: "TopologyMismatchError" });
	expect(
		(await owner.jsm.streams.info(stream.stream)).state.consumer_count,
	).toBe(0);
});
