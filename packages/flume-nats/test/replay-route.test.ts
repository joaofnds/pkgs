import { expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	MAX_PARKING_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { ReplayAttempt } from "@joaofnds/flume/operator";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { headers } from "@nats-io/nats-core";
import {
	addressFor,
	durableAddressFor,
	natsReplayAddress,
	replayHeader,
} from "../src/nats-address";
import { NatsRetention } from "../src/nats-retention";
import { NatsTopologyAdmin } from "../src/nats-topology-admin";
import { NatsParkingTransport } from "../src/operator";
import { NATS_URL, NatsHarness } from "./support/nats-harness";

function subscription(
	topic: Topic,
	name: string,
	delivery = DeliveryMode.Competing,
) {
	return new Subscription({
		topic,
		name,
		delivery,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		execution: { slots: 1 },
		handler: { async handle() {} },
	});
}

function eventFrame(payload: Uint8Array) {
	return new Envelope({
		id: new EventId({ producer: "sender", value: "native-test" }),
		dispatchedAt: new Date(0),
		payload,
	}).toBytes();
}
function replay(
	parking: Topic,
	id: string,
	payload: Uint8Array,
): ReplayAttempt {
	const body = eventFrame(payload);
	return {
		destination: parking.key(),
		id,
		body,
		deadline: Date.now() + 5000,
		eventId: Envelope.parse(body).id.key(),
		async submit(start) {
			const native = start();
			const outcome = await native.outcome;
			await native.retired;
			expect(outcome).toBe("confirmed");
		},
	};
}

it.each([DeliveryMode.Competing, DeliveryMode.Broadcast])(
	"delivers a replay only to its registered %s member and acknowledges its own native position",
	async (mode) => {
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
			idleHeartbeat: 500,
		});
		const topic = new Topic("events");
		const a = subscription(topic, "ship", mode);
		const b =
			mode === DeliveryMode.Competing ? subscription(topic, "audit") : a;
		const topology = await harness.provision({
			liveBytes: 2 * 1024 ** 2,
			subscriptions:
				mode === DeliveryMode.Competing
					? [a, b]
					: [
							{ sub: a, instanceId: "east" },
							{ sub: b, instanceId: "west" },
						],
		});
		const member = topology.manifest.requireSubscription(
			a,
			mode === DeliveryMode.Broadcast ? "east" : undefined,
		);
		const other = topology.manifest.requireSubscription(
			b,
			mode === DeliveryMode.Broadcast ? "west" : undefined,
		);
		const east = await harness.startBroker({}, undefined, {
			instanceId: "east",
		});
		const west = await harness.startBroker({}, undefined, {
			instanceId: "west",
		});
		await using operator = await NatsParkingTransport.connect(topology, {
			servers: NATS_URL,
			user: "shared",
			pass: "test",
		});
		const id = "e".repeat(64);
		const frame = new Uint8Array(MAX_PAYLOAD_BYTES).fill(42);
		await operator.sendLive(topic, replay(topic, id, frame));
		await operator.send(member.parking, replay(member.parking, id, frame));
		await operator.send(member.parking, replay(member.parking, id, frame));
		const receipts = (received: string[]) => async (msg: DeliveredMessage) => {
			expect(msg.body).toEqual(eventFrame(frame));
			await msg.ack();
			received.push(
				JSON.stringify([msg.provenance?.route ?? "live", msg.id, msg.replayId]),
			);
		};
		const target: string[] = [],
			sibling: string[] = [];
		await east.consume(a, receipts(target));
		await west.consume(b, receipts(sibling));
		await waitFor(() => target.length === 3 && sibling.length === 1, {
			timeout: 7000,
		});
		expect(target.toSorted()).toEqual([
			JSON.stringify(["live", "1", null]),
			JSON.stringify(["replay", "1", id]),
			JSON.stringify(["replay", "2", id]),
		]);
		expect(sibling).toEqual([JSON.stringify(["live", "1", null])]);
		expect(
			(await topology.inspectConsumer(harness.jsm, member, "replay")).ack_floor
				.stream_seq,
		).toBe(2);
		expect(
			(await topology.inspectConsumer(harness.jsm, other, "replay")).delivered
				.stream_seq,
		).toBe(0);
		const state = await topology.inspectStream(
			harness.jsm,
			member.parking,
			"replay",
		);
		expect(state.state.messages).toBe(2);
		expect(state.config.duplicate_window).toBeGreaterThan(0);
		expect(state.config.subjects).toEqual([
			natsReplayAddress(member, topology.manifest.generation).subject,
		]);
	},
);

it("reads bounded parking pages past a malformed record and refuses a mismatched destination", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const sub = subscription(new Topic("lookup"), "ship");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const broker = await harness.startBroker();
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	const max = new Uint8Array(MAX_PARKING_FRAME_BYTES);
	await broker.publish(member.parking, Uint8Array.of(255));
	await broker.publish(member.parking, max);
	expect(await operator.page(member.parking, undefined, 1)).toEqual({
		entries: [{ position: "1", frame: Uint8Array.of(255) }],
		next: "1",
	});
	expect((await operator.page(member.parking, "1", 1)).entries).toEqual([
		{ position: "2", frame: max },
	]);
	expect(await operator.read(member.parking, "2")).toEqual({
		position: "2",
		frame: max,
	});
	expect(await operator.read(member.parking, "3")).toBeUndefined();
	await expect(operator.page(member.parking, undefined, 65)).rejects.toThrow();
	await expect(operator.read(sub.topic, "1")).rejects.toThrow();
	await expect(
		operator.send(
			member.parking,
			replay(sub.topic, "a".repeat(64), Uint8Array.of(1)),
		),
	).rejects.toThrow();
	expect(
		(await topology.inspectStream(harness.jsm, member.parking)).state.messages,
	).toBe(2);
});

it("reclaims only the confirmed replay prefix and leaves its live and replay holes intact", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = subscription(new Topic("positions"), "ship");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const broker = await harness.startBroker();
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	await broker.publish(sub.topic, Uint8Array.of(0));
	for (const value of [1, 2, 3])
		await operator.send(
			member.parking,
			replay(member.parking, String(value).repeat(64), Uint8Array.of(value)),
		);
	const held = new Set<string>();
	await broker.consume(sub, async (msg) => {
		if (
			msg.provenance?.route === "replay" &&
			Envelope.parse(msg.body).payload[0] === 1
		)
			await msg.ack();
		else held.add(`${msg.provenance?.route ?? "live"}/${msg.id}`);
	});
	await waitFor(() => held.size === 3, { timeout: 6500 });
	const replayStream = topology.streamReceipt(member.parking, "replay");
	const retention = new NatsRetention(harness.jsm, topology, {
		async confirmedThrough(range) {
			expect(range.stream).toEqual(replayStream);
			expect(range.route).toBe("replay");
			return range.lastSequence;
		},
	});
	const intent = await retention.inspectReplayPurge(member.parking, 1);
	expect(await retention.purge(intent)).toEqual({ through: 1 });
	expect(
		(await topology.inspectStream(harness.jsm, member.parking, "replay")).state,
	).toMatchObject({ first_seq: 2, messages: 2 });
	expect(
		(await topology.inspectStream(harness.jsm, sub.topic)).state,
	).toMatchObject({ first_seq: 1, messages: 1 });
	await operator.send(
		member.parking,
		replay(member.parking, "4".repeat(64), Uint8Array.of(4)),
	);
	await waitFor(() => held.has("replay/4"), { timeout: 6500 });
});

it("quarantines missing replay metadata before invoking the handler and carries the authorized ID into a later park", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = subscription(new Topic("metadata"), "ship");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const address = natsReplayAddress(member, topology.manifest.generation);
	const frame = new Envelope({
		id: new EventId({ producer: "sender", value: "one" }),
		dispatchedAt: new Date(),
		payload: new TextEncoder().encode("42"),
	}).toBytes();
	await harness.js.publish(address.subject, frame);
	const metadata = headers();
	metadata.set(replayHeader, "a".repeat(64));
	await harness.js.publish(address.subject, frame, { headers: metadata });
	const broker = await harness.startBroker();
	const app = new Flume({
		namespace: "service",
		broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	let calls = 0;
	app.on(member, {
		async handle() {
			calls++;
			throw new Error("failed");
		},
	});
	await app.start();
	try {
		const parking = topology.streamReceipt(member.parking);
		await waitFor(
			async () =>
				(await harness.jsm.streams.info(parking.stream)).state.messages === 2,
			{ timeout: 15000 },
		);
		const first = await harness.jsm.streams.getMessage(parking.stream, {
			seq: 1,
		});
		const second = await harness.jsm.streams.getMessage(parking.stream, {
			seq: 2,
		});
		if (!first || !second) throw new Error("missing parked deliveries");
		const bad = DeadLetter.parse(first.data),
			retried = DeadLetter.parse(second.data);
		expect(bad.details.source).toMatchObject({
			cause: "invalid-envelope",
			provenance: { route: "replay", position: "1" },
		});
		expect(bad.body).toEqual(frame);
		expect(retried.details.replayId).toBe("a".repeat(64));
		expect(retried.body).toEqual(frame);
		expect(calls).toBe(3);
	} finally {
		await app.stop();
	}
}, 20000);

it.each(["live", "replay", "both"] as const)(
	"shares one credit across two hot routes and avoids empty fetches for %s backlog",
	async (workload) => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", {
			generation,
			idleHeartbeat: 500,
		});
		const sub = subscription(new Topic(uniqueTopic("traffic")), "member");
		const topology = await harness.provision({ subscriptions: [sub] });
		const member = topology.manifest.requireSubscription(sub);
		const replay = natsReplayAddress(member, generation);
		const live = addressFor(sub.topic, generation);
		const metadata = headers();
		metadata.set(replayHeader, "f".repeat(64));
		const count = 48;
		for (let i = 0; i < count; i++) {
			if (workload !== "replay")
				await harness.js.publish(live.subject, Uint8Array.of(i));
			if (workload !== "live")
				await harness.js.publish(replay.subject, Uint8Array.of(i), {
					headers: metadata,
				});
		}
		const broker = await harness.startBroker();
		const served: string[] = [];
		let active = 0,
			peak = 0;
		const routePulls = await Promise.all(
			[durableAddressFor(member, generation, member.instanceId), replay].map(
				(a) =>
					harness.observeInbox(
						`$JS.API.CONSUMER.MSG.NEXT.${a.stream.name}.${a.durable}`,
					),
			),
		);
		const total = workload === "both" ? count * 2 : count;
		const finished = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		try {
			await broker.consume(sub, async (msg) => {
				active++;
				peak = Math.max(active, peak);
				try {
					await msg.ack();
					served.push(msg.provenance?.route ?? "live");
					if (served.length === total) {
						finished.resolve();
						await hold.promise;
					}
				} finally {
					active--;
				}
			});
			await finished.promise;
			const liveCount = workload === "replay" ? 0 : count;
			const replayCount = workload === "live" ? 0 : count;
			await waitFor(
				() =>
					routePulls[0].getReceived() + routePulls[1].getReceived() >= total,
			);
			expect(routePulls.map((p) => p.getReceived())).toEqual([
				liveCount,
				replayCount,
			]);
			expect(peak).toBe(1);
			if (workload === "both") {
				for (let index = 1; index < total; index++)
					expect(served[index]).not.toBe(served[index - 1]);
			}
		} finally {
			hold.resolve();
			for (const watch of routePulls) watch.unsubscribe();
		}
	},
);

it("recovers from stale replay demand taken by another replica before activation", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const sub = subscription(new Topic("stale"), "worker");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const address = natsReplayAddress(member, generation);
	await harness.js.publish(address.subject, Uint8Array.of(1));
	const broker = await harness.startBroker();
	const confirmed = Promise.withResolvers<string>();
	const handle = await broker.prepare(sub, async (msg) => {
		await msg.ack();
		confirmed.resolve(msg.id);
	});
	const competitor = await harness.js.consumers.get(
		address.stream.name,
		address.durable,
	);
	const stolen = await competitor.next({ expires: 1000 });
	expect(await stolen?.ackAck()).toBe(true);
	const stale = await harness.observePull(address);
	await broker.publish(sub.topic, Uint8Array.of(2));
	await handle.activate();
	expect(await confirmed.promise).toBe("1");
	expect(stale.getReceived()).toBe(1);
	for await (const request of stale) {
		expect(request.json<{ expires: number }>().expires).toBe(1_000_000_000);
	}
});

it.each(["live", "replay"] as const)(
	"admits a cold sibling route before continuous %s backlog drains",
	async (hot) => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", {
			generation,
			idleHeartbeat: 500,
		});
		const sub = subscription(new Topic("fair"), "member");
		const topology = await harness.provision({ subscriptions: [sub] });
		const member = topology.manifest.requireSubscription(sub);
		const subjects = {
			live: addressFor(sub.topic, generation).subject,
			replay: natsReplayAddress(member, generation).subject,
		};
		const metadata = headers();
		metadata.set(replayHeader, "1".repeat(64));
		const publish = (route: "live" | "replay") =>
			harness.js.publish(
				subjects[route],
				Uint8Array.of(12),
				route === "replay" ? { headers: metadata } : undefined,
			);
		for (let i = 0; i < 120; i++) await publish(hot);
		const cold = hot === "live" ? "replay" : "live";
		const broker = await harness.startBroker(),
			observed = Promise.withResolvers<number>(),
			started = Promise.withResolvers<void>();
		let completed = 0;
		await broker.consume(sub, async (msg) => {
			if ((msg.provenance?.route ?? "live") === hot) {
				await Bun.sleep(4);
				await msg.ack();
				if (++completed === 5) started.resolve();
			} else {
				await msg.ack();
				observed.resolve(completed);
			}
		});
		await started.promise;
		await publish(cold);
		expect(await observed.promise).toBeLessThan(120);
	},
);

it("keeps an ambiguous replay's physical request charged until the withheld connection retires", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const sub = subscription(new Topic("retired"), "target");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub),
		address = natsReplayAddress(member, generation);
	const proxy = await harness.proxy();
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: proxy.url,
		user: "shared",
		pass: "test",
	});
	const lost = proxy.dropRepliesAfter(address.subject);
	const result = Promise.withResolvers<string>(),
		released = Promise.withResolvers<void>();
	let retired = false;
	const sending = operator.send(member.parking, {
		...replay(member.parking, "d".repeat(64), Uint8Array.of(1)),
		async submit(start) {
			const physical = start();
			expect(start).toThrow();
			void physical.retired.then(() => {
				retired = true;
				released.resolve();
			});
			result.resolve(await physical.outcome);
		},
	});
	await lost;
	await waitFor(
		async () =>
			(await harness.jsm.streams.info(address.stream.name)).state.messages ===
			1,
	);
	expect(await result.promise).toBe("unknown");
	expect(retired).toBe(false);
	await operator.close();
	await Promise.all([released.promise, sending]);
	expect(retired).toBe(true);
	expect(
		(await harness.jsm.streams.info(address.stream.name)).state.messages,
	).toBe(1);
}, 10000);

it("fits live, parking, both replay streams and all possible broadcast grants in one workload budget", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const topic = new Topic("budgeted");
	const sub = subscription(topic, "audit", DeliveryMode.Broadcast);
	const liveBytes = 768 * 1024 ** 2,
		parkingBytes = 256 * 1024 ** 2;
	// The single-node fixture stores the same byte limits as the replicated profile.
	const topology = await harness.provision({
		liveBytes,
		parkingBytes,
		subscriptions: [
			{ sub, instanceId: "east" },
			{ sub, instanceId: "west" },
		],
	});
	const partition = topology.manifest.partition(topic);
	const infos = [await topology.inspectStream(harness.jsm, topic)];
	for (const member of partition.subscriptions) {
		infos.push(
			await topology.inspectStream(harness.jsm, member.parking),
			await topology.inspectStream(harness.jsm, member.parking, "replay"),
			await topology.inspectStream(harness.jsm, member.parking, "control"),
		);
	}
	let futureClaims = 0;
	for (const grant of harness.grants) {
		const witness = await harness.jsm.streams.info(grant.witness.stream);
		const claim = await harness.jsm.streams.info(grant.claim.stream);
		expect(witness.config.max_bytes).toBe(128 * 1024);
		expect(claim.config.max_bytes).toBe(1024);
		infos.push(witness, claim);
		futureClaims += 127 * claim.config.max_bytes;
	}
	expect(harness.grants.length).toBe(2);
	expect(
		infos.reduce((bytes, info) => bytes + info.config.max_bytes, futureClaims),
	).toBe(1024 ** 3);
	for (const info of infos) {
		expect(info.config.storage).toBe("file");
		expect(info.state.bytes).toBeLessThanOrEqual(info.config.max_bytes);
	}
	// The production constructor performs every partition's admission check before a native create.
	expect(
		() =>
			new NatsTopologyAdmin(harness.jsm, topology.manifest, {
				liveBytes: 600 * 1024,
				parkingBytes,
			}),
	).toThrow(/replay.capacity/);
	expect(
		() =>
			new NatsTopologyAdmin(harness.jsm, topology.manifest, {
				liveBytes,
				parkingBytes: 100 * 1024,
			}),
	).toThrow(/parking.capacity/);
});

it.each(["leased", "delayed-nak"])(
	"keeps fresh live throughput while a replay is %s on a different replica",
	async (mode) => {
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
			idleHeartbeat: 500,
		});
		const sub = subscription(new Topic(uniqueTopic()), "one");
		const topology = await harness.provision({ subscriptions: [sub] });
		const member = topology.manifest.requireSubscription(sub);
		const replay = natsReplayAddress(member, topology.manifest.generation);
		const metadata = headers();
		metadata.set(replayHeader, "a".repeat(64));
		await harness.js.publish(replay.subject, Uint8Array.of(0), {
			headers: metadata,
		});
		const holder = await harness.js.consumers.get(
			replay.stream.name,
			replay.durable,
		);
		const held = await holder.next({ expires: 1000 });
		if (!held) throw new Error("missing leased replay");
		if (mode === "delayed-nak") held.nak(30000);
		const live = addressFor(sub.topic, topology.manifest.generation);
		for (let i = 0; i < 64; i++)
			await harness.js.publish(live.subject, Uint8Array.of(i));
		const broker = await harness.startBroker();
		let completed = 0;
		const probes = await harness.observeInbox(
			`$JS.API.CONSUMER.MSG.NEXT.${replay.stream.name}.${replay.durable}`,
		);
		const hold = Promise.withResolvers<void>();
		try {
			await broker.consume(sub, async (msg) => {
				await msg.ack();
				if (++completed === 64) await hold.promise;
			});
			await waitFor(() => completed === 64);
			expect(probes.getReceived()).toBeGreaterThan(0);
			const observed = probes.getReceived();
			let checked = 0;
			for await (const request of probes) {
				const command = request.json<{
					batch: number;
					no_wait: boolean;
					expires: number;
				}>();
				expect(command).toMatchObject({ batch: 1, no_wait: true });
				expect(command.expires).toBeLessThanOrEqual(50_000_000);
				if (++checked === observed) break;
			}
		} finally {
			hold.resolve();
			probes.unsubscribe();
		}
		expect((await holder.info()).num_ack_pending).toBe(1);
	},
);

it("refuses a declared event ID that differs from the immutable envelope for both physical writers", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const sub = subscription(new Topic("identity"), "ship");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	let submissions = 0;
	for (const route of ["live", "replay"] as const) {
		const destination = route === "live" ? sub.topic : member.parking;
		const attempt = {
			...replay(destination, "a".repeat(64), Uint8Array.of(1)),
			eventId: new EventId({ producer: "other", value: "id" }).key(),
			async submit() {
				submissions++;
			},
		};
		await expect(
			route === "live"
				? operator.sendLive(destination, attempt)
				: operator.send(destination, attempt),
		).rejects.toThrow("eventId");
		const expired = {
			...replay(destination, "a".repeat(64), Uint8Array.of(1)),
			deadline: Date.now() - 1,
			submit: attempt.submit,
		};
		await expect(
			route === "live"
				? operator.sendLive(destination, expired)
				: operator.send(destination, expired),
		).rejects.toMatchObject({ reason: "deadline" });
		const info = await topology.inspectStream(
			harness.jsm,
			destination,
			route === "replay" ? "replay" : undefined,
		);
		expect(info.state.messages).toBe(0);
	}
	expect(submissions).toBe(0);
});

it("enforces one replay durable and refuses send and bind when the registered durable disappears", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const sub = subscription(new Topic("exclusive"), "ship");
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const target = await topology.inspectConsumer(harness.jsm, member, "replay");
	const stream = await topology.inspectStream(
		harness.jsm,
		member.parking,
		"replay",
	);
	expect(stream.config.max_consumers).toBe(1);
	const other = { ...target.config, name: "other", durable_name: "other" };
	await expect(
		harness.jsm.consumers.add(target.stream_name, other),
	).rejects.toThrow();
	expect(
		(await harness.jsm.streams.info(target.stream_name)).state.consumer_count,
	).toBe(1);
	const broker = await harness.startBroker();
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	await harness.jsm.consumers.delete(target.stream_name, target.name);
	const send = () =>
		operator.send(
			member.parking,
			replay(member.parking, "b".repeat(64), Uint8Array.of(2)),
		);
	await expect(send()).rejects.toThrow("membership");
	await expect(broker.prepare(sub, async () => {})).rejects.toThrow();
	await harness.jsm.consumers.add(target.stream_name, other);
	await expect(send()).rejects.toThrow();
	await expect(broker.prepare(sub, async () => {})).rejects.toThrow();
	expect(
		(await harness.jsm.streams.info(target.stream_name)).state.messages,
	).toBe(0);
});
