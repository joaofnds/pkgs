import { expect, it } from "bun:test";
import { join } from "node:path";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryAdmission,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	PermanentFailure,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor, waitForResult } from "@joaofnds/flume-tck";
import { NatsStreamsBroker } from "../src";
import { addressFor } from "../src/nats-address";
import { NatsParkingTransport } from "../src/operator";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { parkingSubscription } from "./support/parking-subscription";

function present<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("missing native parking evidence");
	return value;
}

it("retains a refused permanent decision across process loss and allows one authorized trial on a fresh runtime", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const stream = topology.streamReceipt(member.topic);
	const park = topology.streamReceipt(member.parking);
	const ctl = topology.streamReceipt(member.parking, "control");
	const config = {
		generation,
		topic: sub.topic.name,
		url: NATS_URL,
		options: {
			profile: "single-node-test",
			liveBytes: 1024 ** 2,
			parkingBytes: 1024 ** 2,
			ackWaitMs: 15000,
		},
		registration: {
			authority: topology.authority,
			streams: [
				stream,
				park,
				ctl,
				topology.streamReceipt(member.parking, "replay"),
			],
			consumers: [
				topology.consumerReceipt(member),
				topology.consumerReceipt(member, "replay"),
			],
		},
	};
	const broker = await harness.startBroker();
	const event = new Envelope({
		id: new EventId({ producer: "checkout", value: "first" }),
		dispatchedAt: new Date(),
		payload: new TextEncoder().encode(`"${"x".repeat(MAX_PAYLOAD_BYTES - 2)}"`),
	}).toBytes();
	await broker.publish(sub.topic, event);
	const child = Bun.spawn(
		[
			process.execPath,
			join(__dirname, "support/parking-process.ts"),
			JSON.stringify(config),
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const killTimer = setTimeout(() => child.kill(), 6000);
	try {
		const [code, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, out: out.trim(), err: err.trim() }).toEqual({
			code: 0,
			out: JSON.stringify({ calls: 1, failed: 1 }),
			err: "",
		});
	} finally {
		clearTimeout(killTimer);
		child.kill();
		await child.exited;
	}
	const control = async () =>
		JSON.parse(
			present(
				await harness.jsm.streams.getMessage(ctl.stream, {
					last_by_subj: ctl.stream.replaceAll("~", "."),
				}),
			).string(),
		);
	expect((await control()).entries[0]).toMatchObject({
		key: "live/1",
		attempts: 1,
		confirmed: false,
	});
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
	).toBe(1);
	expect((await harness.jsm.streams.info(park.stream)).state.messages).toBe(0);
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	let invoked = 0,
		held = 0,
		confirmed = 0,
		trialGranted = false;
	await broker.consume(sub, async (msg) => {
		const state = await present(msg.disposition).begin();
		if (state === "invoke") {
			invoked++;
			await msg.ack();
			return;
		}
		if (state === "held") {
			held++;
			if (!trialGranted && held >= 2) {
				await operator.authorizeParkingTrial(member.parking, {
					route: "live",
					position: "1",
				});
				trialGranted = true;
			}
			await msg.nack(30);
			return;
		}
		if (state === "resume-parking")
			await present(msg.disposition).resumeParking();
		await msg.ack();
		confirmed++;
	});
	await waitFor(() => confirmed === 1, { timeout: 23000 });
	expect(invoked).toBe(0);
	expect(held).toBeGreaterThanOrEqual(2);
	expect(harness.probe.parkingIncidents).toHaveLength(1);
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).ack_floor.stream_seq,
	).toBe(1);
	expect((await control()).entries).toHaveLength(0);
	const page = await operator.page(member.parking);
	expect(page.entries).toHaveLength(1);
	expect(page.entries[0].position).toBe("2");
	expect(DeadLetter.parse(present(page.entries[0].frame)).body).toEqual(event);
}, 30000);

it("keeps two independent parking attempts and admits fresh work throughout thirty seconds of actual sink refusal", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { handlerDeadlineMs: 1000, slots: 2 },
		parkingRetry: {
			maxAttempts: 8,
			initialMs: 100,
			maximumMs: 100,
			attemptTimeoutMs: 500,
		},
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const source = topology.streamReceipt(member.topic);
	const sink = topology.streamReceipt(member.parking);
	const ctl = topology.streamReceipt(member.parking, "control");
	const admin = await harness.startBroker();
	const denied = await harness.startBroker({
		user: "park-denied",
		pass: "test",
	});
	const calls: number[] = [];
	const handler = {
		async handle(event: { payload: unknown }) {
			const value = Number(event.payload);
			calls.push(value);
			if (value < 3) throw new PermanentFailure("refused order");
		},
	};
	const host = (broker: NatsStreamsBroker) => {
		const app = new Flume({
			namespace: "parking",
			broker,
			clock: new SystemClock(),
			codec: new JsonCodec(),
			probe: new FakeProbe(),
		});
		app.on(member, handler);
		return app;
	};
	const attempts = async () => {
		const last = (await harness.jsm.streams.info(ctl.stream)).state.last_seq;
		if (!last) return [];
		const msg = await harness.jsm.streams.getMessage(ctl.stream, { seq: last });
		return msg
			? (JSON.parse(msg.string()).entries as {
					key: string;
					attempts: number;
					confirmed: boolean;
				}[])
			: [];
	};
	const app = host(denied);
	await app.start();
	const event = (n: number) =>
		new Envelope({
			id: new EventId({ producer: "orders", value: String(n) }),
			dispatchedAt: new Date(),
			payload: new TextEncoder().encode(String(n)),
		}).toBytes();
	const originals = [1, 2, 3].map(event);
	try {
		await admin.publish(sub.topic, originals[0]);
		await waitFor(async () =>
			(await attempts()).some((e) => e.key === "live/1" && e.attempts === 1),
		);
		const since = performance.now();
		await admin.publish(sub.topic, originals[1]);
		await admin.publish(sub.topic, originals[2]);
		await waitFor(() => calls.includes(3));
		await waitFor(
			async () => {
				const es = await attempts();
				return es.length === 2 && es.every((e) => e.attempts >= 1);
			},
			{ timeout: 20000 },
		);
		await Bun.sleep(Math.max(0, 30000 - (performance.now() - since)));
		const stalled = await topology.inspectConsumer(harness.jsm, member);
		expect(stalled.num_ack_pending).toBe(2);
		expect(
			(await attempts()).every((e) => e.attempts <= 3 && !e.confirmed),
		).toBe(true);
		expect((await harness.jsm.streams.info(source.stream)).state.messages).toBe(
			3,
		);
		expect((await harness.jsm.streams.info(sink.stream)).state.messages).toBe(
			0,
		);
	} finally {
		await app.stop();
		await denied.close();
	}
	const restored = host(admin);
	await restored.start();
	try {
		await waitFor(
			async () =>
				(await topology.inspectConsumer(harness.jsm, member)).ack_floor
					.stream_seq === 3,
			{ timeout: 34000 },
		);
		expect(calls.toSorted()).toEqual([1, 2, 3]);
		// An ambiguous reservation may leave an empty native fence between the two parking frames.
		await using operator = await NatsParkingTransport.connect(topology, {
			servers: NATS_URL,
			user: "shared",
			pass: "test",
		});
		const page = await operator.page(member.parking);
		expect(page.next).toBeUndefined();
		const bodies = page.entries.map(({ frame }) =>
			Buffer.from(DeadLetter.parse(present(frame)).body).toString("hex"),
		);
		expect(bodies.toSorted()).toEqual(
			originals
				.slice(0, 2)
				.map((bytes) => Buffer.from(bytes).toString("hex"))
				.toSorted(),
		);
	} finally {
		await restored.stop();
	}
}, 75000);

it("refuses a full sink, retains a 64 KiB original, and fences recovery after capacity returns", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
		parkingBytes: 100 * 1024,
	});
	const member = topology.manifest.requireSubscription(sub);
	const sink = topology.streamReceipt(member.parking);
	const broker = await harness.startBroker();
	const body = new Uint8Array(MAX_LIVE_FRAME_BYTES).fill(0xfe);
	await broker.publish(member.parking, body);
	await broker.publish(sub.topic, body);
	const receipt = Promise.withResolvers<DeliveredMessage>();
	await broker.consume(sub, async (msg) => {
		receipt.resolve(msg);
	});
	const msg = await receipt.promise;
	const frame = new DeadLetter({
		body: msg.body,
		details: {
			destination: member.parking.key(),
			source: { cause: "invalid-envelope", brokerId: msg.id },
			deliveryCount: 1,
			parkedAt: new Date(),
			handlerInvoked: false,
		},
	}).toBytes();
	await expect(msg.park(member.parking, frame)).rejects.toMatchObject({
		outcome: "rejected",
	});
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
	).toBe(1);
	expect((await harness.jsm.streams.info(sink.stream)).state.messages).toBe(1);
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	const source = { route: "live" as const, position: msg.id };
	await expect(
		operator.authorizeParkingTrial(member.parking, source),
	).rejects.toThrow("recoveryHeadroom");
	await harness.jsm.streams.purge(sink.stream, { seq: 2 });
	await operator.authorizeParkingTrial(member.parking, source);
	await present(msg.disposition).resumeParking();
	await msg.ack();
	const page = await operator.page(member.parking);
	expect(page.entries).toHaveLength(1);
	expect(DeadLetter.parse(present(page.entries[0].frame)).body).toEqual(body);
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
	).toBe(0);
});

it("leaves the native original pending when the control credential cannot record a terminal decision", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const sink = topology.streamReceipt(member.parking);
	const control = topology.streamReceipt(member.parking, "control");
	const broker = await harness.startBroker({
		user: "control-denied",
		pass: "test",
	});
	await broker.publish(sub.topic, Uint8Array.of(9));
	const receipt = Promise.withResolvers<DeliveredMessage>();
	await broker.consume(sub, async (msg) => {
		receipt.resolve(msg);
	});
	const msg = await receipt.promise;
	await expect(
		msg.park(member.parking, Uint8Array.of(10)),
	).rejects.toMatchObject({ outcome: "refused" });
	expect((await harness.jsm.streams.info(control.stream)).state.messages).toBe(
		0,
	);
	expect((await harness.jsm.streams.info(sink.stream)).state.messages).toBe(0);
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
	).toBe(1);
});

it.each(["before-park", "after-park", "before-original-ack"] as const)(
	"recovers ambiguous %s without a second parked effect when the old socket resumes",
	async (fault) => {
		const generation = uniqueTopic();
		await using harness = await NatsHarness.start("shared", {
			generation,
			idleHeartbeat: 500,
		});
		const sub = new Subscription({
			...parkingSubscription(uniqueTopic()),
			parkingRetry: {
				maxAttempts: 3,
				initialMs: 100,
				maximumMs: 100,
				attemptTimeoutMs: 300,
			},
		});
		const topology = await harness.provision({
			subscriptions: [sub],
			ackWaitMs: 15000,
		});
		const member = topology.manifest.requireSubscription(sub);
		const address = addressFor(member.parking, generation);
		const proxy = await harness.proxy();
		const old = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			undefined,
			{ transport: { settlement: { timeoutMs: 300 } } },
		);
		const fresh = await harness.startBroker();
		const mark =
			fault === "before-original-ack"
				? proxy.stallOn("+ACK")
				: fault === "after-park"
					? proxy.dropRepliesAfter(address.subject)
					: proxy.stallOn(address.subject);
		const failure = Promise.withResolvers<unknown>();
		const first = await old.consume(sub, async (msg) => {
			try {
				await msg.park(member.parking, Uint8Array.of(7, 9));
				await msg.ack();
			} catch (error) {
				failure.resolve(error);
			}
		});
		await fresh.publish(sub.topic, Uint8Array.of(7));
		await mark;
		const cause = await failure.promise;
		if (fault === "before-original-ack")
			expect(cause).toBeInstanceOf(SettlementUnconfirmedError);
		else expect(cause).toMatchObject({ outcome: "unknown" });
		await first.stop();
		expect(
			(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
		).toBe(1);
		expect(
			(await harness.jsm.streams.info(address.stream.name)).state.messages,
		).toBe(fault === "before-park" ? 0 : 1);
		const recovered = Promise.withResolvers<string>();
		const peer = await fresh.consume(sub, async (msg) => {
			const state = await present(msg.disposition).begin();
			if (state === "resume-parking")
				await present(msg.disposition).resumeParking();
			if (state === "held") {
				await msg.nack(100);
				return;
			}
			await msg.ack();
			recovered.resolve(state);
		});
		try {
			expect(
				await waitForResult(
					recovered.promise,
					"peer settled retained source",
					22000,
				),
			).toBe(fault === "before-park" ? "resume-parking" : "settle");
			expect(
				(await topology.inspectConsumer(harness.jsm, member)).ack_floor
					.stream_seq,
			).toBe(1);
			proxy.resume();
			// A later confirmed command on the original connection orders all previously withheld commands.
			await old.publish(member.parking, Uint8Array.of(11));
			const messages = (await harness.jsm.streams.info(address.stream.name))
				.state.messages;
			expect(messages).toBe(fault === "before-park" ? 3 : 2);
			await using operator = await NatsParkingTransport.connect(topology, {
				servers: NATS_URL,
				user: "shared",
				pass: "test",
			});
			const page = await operator.page(member.parking);
			expect(page.entries.map((e) => Array.from(present(e.frame)))).toEqual([
				[7, 9],
				[11],
			]);
		} finally {
			proxy.resume();
			await peer.stop();
		}
	},
	30000,
);

it("refuses a third unresolved decision while its native source remains on the durable", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const broker = await harness.startBroker({
		user: "park-denied",
		pass: "test",
	});
	const failed: string[] = [];
	await broker.consume(sub, async (msg) => {
		try {
			await msg.park(member.parking, msg.body);
		} catch {
			failed.push(msg.id);
		}
	});
	for (let sequence = 1; sequence <= 3; sequence++) {
		await broker.publish(sub.topic, Uint8Array.of(sequence));
		await waitFor(() => failed.includes(String(sequence)));
	}
	const ctl = await topology.inspectStream(
		harness.jsm,
		member.parking,
		"control",
	);
	const msg = await harness.jsm.streams.getMessage(ctl.config.name, {
		seq: ctl.state.last_seq,
	});
	expect(
		JSON.parse(present(msg).string()).entries.map(
			(e: { key: string }) => e.key,
		),
	).toEqual(["live/1", "live/2"]);
	expect(
		(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
	).toBe(3);
	expect(
		(await topology.inspectStream(harness.jsm, member.parking)).state.messages,
	).toBe(0);
});

it("parking recovery coalesces operator challenges under unchanged worker ACL, reports a durable incident and expires a verified trial before native handoff", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { slots: 1, handlerDeadlineMs: 3000 },
		parkingRetry: {
			maxPending: 2,
			maxAttempts: 1,
			initialMs: 50,
			maximumMs: 50,
			episodeTimeoutMs: 1000,
			attemptTimeoutMs: 300,
		},
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const native = addressFor(member.parking, generation);
	const source = { route: "live" as const, position: "1" };
	const login = { servers: NATS_URL, user: "shared", pass: "test" };
	await using operator = await NatsParkingTransport.connect(topology, login);
	const proxy = await harness.proxy();
	const denied = await harness.startBroker({
		servers: proxy.url,
		user: "park-denied",
		pass: "test",
	});
	const captures: DeliveredMessage[] = [];
	const old = await denied.consume(sub, async (msg) => {
		captures.push(msg);
	});
	await denied.publish(sub.topic, Uint8Array.of(42));
	await waitFor(() => captures.length === 1);
	await expect(
		captures[0].park(member.parking, Uint8Array.of(42)),
	).rejects.toThrow();
	await captures[0].nack(25);
	await waitFor(() => captures.length === 2);
	const original = captures[1];
	const control = addressFor(member.parking, generation, "control");
	const lost = proxy.dropRepliesAfter(`HPUB ${control.subject} `);
	const detecting = expect(
		present(original.disposition).begin(),
	).rejects.toThrow();
	await lost;
	await detecting;
	proxy.resume();
	const incident = present(await operator.parkingIncident(member.parking));
	expect(incident).toMatchObject({ position: "1", attempts: 1 });
	expect(harness.probe.parkingIncidents).toHaveLength(0);
	void proxy.stallOn(`HPUB ${native.subject} `);
	await Promise.all(
		[1, 2, 3].map(() => operator.authorizeParkingTrial(member.parking, source)),
	);
	const first = present(await operator.parkingDecision(member.parking, source));
	for (let attempt = 0; attempt < 3; attempt++) {
		await operator.authorizeParkingTrial(member.parking, source);
		expect(await present(original.disposition).begin()).toBe("held");
		await expect(
			present(original.disposition).resumeParking(),
		).rejects.toThrow();
	}
	expect(await operator.parkingDecision(member.parking, source)).toMatchObject({
		attempts: 1,
		trialAuthorized: false,
		challengeExpiresAt: first.challengeExpiresAt,
	});
	expect(proxy.isStalled).toBe(false);
	expect(
		(await harness.jsm.streams.info(native.stream.name)).state.messages,
	).toBe(0);
	proxy.resume();
	await original.nack(250);
	await old.stop();
	await denied.close();
	await using independent = await NatsParkingTransport.connect(topology, login);
	expect(await independent.parkingIncident(member.parking)).toEqual(incident);
	const fresh = await harness.startBroker();
	const received = Promise.withResolvers<DeliveredMessage>();
	await fresh.consume(sub, async (msg) => received.resolve(msg));
	const msg = await received.promise;
	await operator.authorizeParkingTrial(member.parking, source);
	expect(await present(msg.disposition).begin()).toBe("resume-parking");
	await waitFor(
		async () =>
			!(await operator.parkingDecision(member.parking, source))
				?.trialAuthorized,
		{ timeout: 1700 },
	);
	await expect(present(msg.disposition).resumeParking()).rejects.toThrow();
	expect(
		(await harness.jsm.streams.info(native.stream.name)).state.messages,
	).toBe(0);
	expect(
		(await operator.parkingDecision(member.parking, source))?.attempts,
	).toBe(1);
	await independent.authorizeParkingTrial(member.parking, source);
	await present(msg.disposition).resumeParking();
	await msg.ack();
	expect(await independent.parkingIncident(member.parking)).toMatchObject({
		id: incident.id,
		resolvedAt: expect.any(Number),
	});
	expect(
		(await harness.jsm.streams.info(native.stream.name)).state.messages,
	).toBe(2);
});

it("parking recovery reserves the last handler seat across simultaneous native replicas and returns it immediately on ACK", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 1 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const done = Promise.withResolvers<void>();
	const brokers = await Promise.all(
		[1, 2].map(() =>
			harness.startBroker({}, undefined, {
				admission: new DeliveryAdmission(),
			}),
		),
	);
	const messages = await Promise.all(
		brokers.map(async (broker, index) => {
			const received = Promise.withResolvers<DeliveredMessage>();
			await broker.consume(sub, async (msg) => {
				received.resolve(msg);
				await done.promise;
			});
			await broker.publish(sub.topic, Uint8Array.of(index));
			return received.promise;
		}),
	);
	const admitted = await Promise.all(
		messages.map((m) => present(m.disposition).begin()),
	);
	expect(admitted.toSorted()).toEqual(["held", "invoke"]);
	await messages[admitted.indexOf("invoke")].ack();
	const next = messages[admitted.indexOf("held")];
	expect(await present(next.disposition).begin()).toBe("invoke");
	const frame = Uint8Array.of(57);
	const parking = next.park(member.parking, frame);
	frame[0] = 9;
	await parking;
	await next.ack();
	const sink = await topology.inspectStream(harness.jsm, member.parking);
	expect(sink.state.messages).toBe(1);
	expect(
		(await harness.jsm.streams.getMessage(sink.config.name, { seq: 1 }))?.data,
	).toEqual(Uint8Array.of(57));
	done.resolve();
});

it("parking recovery reuses bounded control capacity over a healthy handler burst", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 64 },
	});
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const broker = await harness.startBroker();
	let calls = 0;
	const app = new Flume({
		namespace: "parking",
		broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	app.on(member, {
		async handle() {
			calls++;
		},
	});
	const frame = new Envelope({
		id: new EventId({ producer: "test", value: "ok" }),
		payload: new TextEncoder().encode("1"),
		dispatchedAt: new Date(),
	}).toBytes();
	for (let index = 0; index < 64; index++)
		await broker.publish(sub.topic, frame);
	const start = performance.now();
	try {
		await app.start();
		await waitFor(
			async () =>
				(await topology.inspectConsumer(harness.jsm, member)).ack_floor
					.stream_seq === 64,
		);
		const controls = await topology.inspectStream(
			harness.jsm,
			member.parking,
			"control",
		);
		expect(calls).toBe(64);
		expect(controls.state.last_seq).toBe(1);
		console.log(
			"JetStream acknowledged 64 healthy handlers with one control CAS in",
			Math.round(performance.now() - start),
			"ms",
		);
	} finally {
		await app.stop();
	}
});

it("holds the third handler before invocation at capacity and runs it once after recovery", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const denied = await harness.startBroker({
		user: "park-denied",
		pass: "test",
	});
	const restored = await harness.startBroker();
	const held: string[] = [],
		calls: number[] = [];
	const probe = Object.assign(new FakeProbe(), {
		parkingHeld(_sub: unknown, msg: { id: string }) {
			held.push(msg.id);
		},
	});
	const host = (broker: NatsStreamsBroker) => {
		const flume = new Flume({
			namespace: "parking",
			broker,
			clock: new SystemClock(),
			codec: new JsonCodec(),
			probe,
		});
		flume.on(member, {
			async handle(event) {
				calls.push(Number(event.payload));
				throw new PermanentFailure("cannot complete");
			},
		});
		return flume;
	};
	await using operator = await NatsParkingTransport.connect(topology, {
		servers: NATS_URL,
		user: "shared",
		pass: "test",
	});
	const old = host(denied);
	await old.start();
	try {
		for (const n of [1, 2, 3]) {
			const body = new Envelope({
				id: new EventId({ producer: "test", value: String(n) }),
				dispatchedAt: new Date(0),
				payload: new TextEncoder().encode(String(n)),
			}).toBytes();
			await restored.publish(sub.topic, body);
			if (n < 3)
				await waitFor(
					async () =>
						(
							await operator.parkingDecision(member.parking, {
								route: "live",
								position: String(n),
							})
						)?.attempts === 1,
				);
		}
		await waitFor(() => held.includes("3"));
		expect(calls).toEqual([1, 2]);
		expect(
			await operator.parkingDecision(member.parking, {
				route: "live",
				position: "3",
			}),
		).toBeUndefined();
	} finally {
		await old.stop();
		await denied.close();
	}
	for (const position of ["1", "2"])
		await operator.authorizeParkingTrial(member.parking, {
			route: "live",
			position,
		});
	const fresh = host(restored);
	await fresh.start();
	try {
		await waitFor(
			async () =>
				(await topology.inspectConsumer(harness.jsm, member)).ack_floor
					.stream_seq === 3,
			{ timeout: 35000 },
		);
		expect(calls).toEqual([1, 2, 3]);
		expect((await operator.page(member.parking)).entries).toHaveLength(3);
	} finally {
		await fresh.stop();
	}
}, 45000);

it("releases an abandoned handler reservation on broker time and rejects late spending on the retired socket", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 1 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 15000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const first = await harness.startBroker({}, undefined, {
		admission: new DeliveryAdmission(),
	});
	const second = await harness.startBroker({}, undefined, {
		admission: new DeliveryAdmission(),
	});
	const given = Promise.withResolvers<DeliveredMessage>();
	await first.consume(sub, async (msg) => given.resolve(msg));
	await second.publish(sub.topic, Uint8Array.of(5));
	const old = await given.promise;
	expect(await present(old.disposition).begin()).toBe("invoke");
	await first.close();
	const decisions: string[] = [];
	const finished = Promise.withResolvers<void>();
	await second.consume(sub, async (msg) => {
		const action = await present(msg.disposition).begin();
		decisions.push(action);
		if (action === "held") {
			await msg.nack(500);
			return;
		}
		await msg.ack();
		if (msg.id === "1") finished.resolve();
	});
	await second.publish(sub.topic, Uint8Array.of(6));
	await waitFor(() => decisions.includes("held"));
	await finished.promise;
	await expect(old.park(member.parking, old.body)).rejects.toThrow();
	expect(
		(await topology.inspectStream(harness.jsm, member.parking)).state.messages,
	).toBe(0);
	await waitFor(
		async () =>
			(await topology.inspectConsumer(harness.jsm, member)).ack_floor
				.stream_seq === 2,
		{ timeout: 2000 },
	);
	expect(decisions.filter((action) => action === "invoke")).toHaveLength(2);
}, 23000);

it("admits four replicas' original deliveries when their native parking grant publications conflict", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { slots: 1, handlerDeadlineMs: 3000 },
		parkingRetry: { maxPending: 64 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const marker = `HPUB ${addressFor(member.parking, generation, "control").subject} `;
	const control = topology.streamReceipt(member.parking, "control").stream;
	const proxies = await Promise.all([1, 2, 3, 4].map(() => harness.proxy()));
	const release = Promise.withResolvers<void>();
	try {
		const messages: DeliveredMessage[] = [];
		for (const peer of proxies) {
			const broker = await harness.startBroker(
				{ servers: peer.url },
				undefined,
				{ admission: new DeliveryAdmission() },
			);
			const next = Promise.withResolvers<DeliveredMessage>();
			await broker.consume(sub, async (m) => {
				next.resolve(m);
				await release.promise;
			});
			await broker.publish(sub.topic, Uint8Array.of(messages.length));
			messages.push(await next.promise);
		}
		const firstWrites = proxies.map((p) => p.stallOn(marker));
		const decisions = messages.map((m) => present(m.disposition).begin());
		await Promise.all(firstWrites);
		for (let winner = 0; winner < 3; winner++) {
			proxies[winner].resume();
			expect(await decisions[winner]).toBe("invoke");
			if (winner === 2) break;
			const nextWrites = proxies.slice(winner + 1).map((p) => {
				p.resume();
				return p.stallOn(marker);
			});
			await Promise.all(nextWrites);
		}
		proxies[3].resume();
		const actions = await Promise.all(decisions);
		const info = await harness.jsm.streams.info(control);
		expect({ actions, grants: info.state.last_seq }).toEqual({
			actions: ["invoke", "invoke", "invoke", "invoke"],
			grants: 4,
		});
		for (const msg of messages) {
			expect(msg.deliveryCount).toBe(1);
			await msg.ack();
		}
		const native = await topology.inspectConsumer(harness.jsm, member);
		expect(native.ack_floor.stream_seq).toBe(4);
		expect(native.num_redelivered).toBe(0);
	} finally {
		for (const p of proxies) p.resume();
		release.resolve();
	}
});

it("returns an idle pooled parking reservation to a replica receiving fresh work at the last seat", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 4 },
	});
	const topology = await harness.provision({ subscriptions: [sub] });
	const member = topology.manifest.requireSubscription(sub);
	const old = await harness.startBroker({}, undefined, {
		admission: new DeliveryAdmission(),
	});
	const peer = await harness.startBroker(
		{ user: "park-denied", pass: "test" },
		undefined,
		{ admission: new DeliveryAdmission() },
	);
	const gate = Promise.withResolvers<void>();
	const acked = Promise.withResolvers<void>();
	try {
		await old.consume(sub, async (msg) => {
			expect(await present(msg.disposition).begin()).toBe("invoke");
			await msg.ack();
			acked.resolve();
			await gate.promise;
		});
		await old.publish(sub.topic, Uint8Array.of(1));
		await acked.promise;
		const observations: string[] = [];
		await peer.consume(sub, async (msg) => {
			const action = await present(msg.disposition).begin();
			if (action === "invoke") {
				if (msg.id === "5") await msg.ack();
				else await expect(msg.park(member.parking, msg.body)).rejects.toThrow();
			}
			observations.push(action);
		});
		for (const i of [2, 3, 4, 5]) {
			await peer.publish(sub.topic, Uint8Array.of(i));
			await waitFor(() => observations.length === i - 1);
		}
		expect(observations).toEqual(["invoke", "invoke", "invoke", "invoke"]);
		const info = await topology.inspectConsumer(harness.jsm, member);
		expect(info.num_ack_pending).toBe(3);
		expect(info.num_redelivered).toBe(0);
	} finally {
		gate.resolve();
	}
});

it("retires a stopped binding's idle grant after five native CAS rejections on the original socket", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { slots: 2, handlerDeadlineMs: 3000 },
		parkingRetry: { maxPending: 8 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const ctl = addressFor(member.parking, generation, "control");
	const peer = await harness.proxy();
	const broker = await harness.startBroker({ servers: peer.url });
	const acked = Promise.withResolvers<void>();
	const handle = await broker.consume(sub, async (msg) => {
		expect(await present(msg.disposition).begin()).toBe("invoke");
		await msg.ack();
		acked.resolve();
	});
	try {
		await broker.publish(sub.topic, Uint8Array.of(1));
		await acked.promise;
		const marker = `HPUB ${ctl.subject} `;
		let pending = peer.stallOn(marker);
		await handle.stop();
		for (let i = 0; i < 5; i++) {
			await pending;
			const saved = present(
				await harness.jsm.streams.getMessage(ctl.stream.name, {
					last_by_subj: ctl.subject,
				}),
			);
			expect(JSON.parse(saved.string()).grants).toMatchObject([{ units: 2 }]);
			await harness.js.publish(ctl.subject, saved.data, {
				expect: { streamName: ctl.stream.name, lastSequence: saved.seq },
				retries: 1,
			});
			peer.resume();
			if (i < 4) pending = peer.stallOn(marker);
		}
		await waitFor(async () => {
			const saved = present(
				await harness.jsm.streams.getMessage(ctl.stream.name, {
					last_by_subj: ctl.subject,
				}),
			);
			return saved.seq === 7 && JSON.parse(saved.string()).grants.length === 0;
		});
		expect(
			(await topology.inspectConsumer(harness.jsm, member)).ack_floor
				.stream_seq,
		).toBe(1);
	} finally {
		peer.resume();
	}
});

it("reconciles a lost positive grant return without taking a held handler's remaining unit", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		execution: { slots: 2, handlerDeadlineMs: 5000 },
		parkingRetry: { maxPending: 8, attemptTimeoutMs: 200 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const ctl = addressFor(member.parking, generation, "control");
	const peer = await harness.proxy();
	const broker = await harness.startBroker({ servers: peer.url });
	const held = Promise.withResolvers<DeliveredMessage>();
	const release = Promise.withResolvers<void>();
	try {
		await broker.consume(sub, async (msg) => {
			expect(await present(msg.disposition).begin()).toBe("invoke");
			held.resolve(msg);
			await release.promise;
		});
		await broker.publish(sub.topic, Uint8Array.of(2));
		const msg = await held.promise;
		const lost = peer.dropRepliesAfter(`HPUB ${ctl.subject} `);
		await lost;
		const saved = present(
			await harness.jsm.streams.getMessage(ctl.stream.name, {
				last_by_subj: ctl.subject,
			}),
		);
		expect(JSON.parse(saved.string()).grants).toMatchObject([
			{ units: 1, returned: 1 },
		]);
		const retry = peer.stallOn(`$JS.API.STREAM.INFO.${ctl.stream.name}`);
		await retry;
		peer.resume();
		await msg.park(member.parking, msg.body);
		await msg.ack();
		expect(
			(await topology.inspectConsumer(harness.jsm, member)).ack_floor
				.stream_seq,
		).toBe(1);
		expect(
			(await topology.inspectStream(harness.jsm, member.parking)).state
				.messages,
		).toBe(1);
	} finally {
		peer.resume();
		release.resolve();
	}
});

it("records the handler's parking decision after five competing writes before its grant expires", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", {
		generation,
		idleHeartbeat: 500,
	});
	const sub = parkingSubscription(uniqueTopic());
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const ctl = addressFor(member.parking, generation, "control");
	const peer = await harness.proxy();
	const broker = await harness.startBroker({ servers: peer.url });
	const held = Promise.withResolvers<DeliveredMessage>();
	const release = Promise.withResolvers<void>();
	try {
		await broker.consume(sub, async (msg) => {
			expect(await present(msg.disposition).begin()).toBe("invoke");
			held.resolve(msg);
			await release.promise;
		});
		await broker.publish(sub.topic, Uint8Array.of(1));
		const msg = await held.promise;
		const marker = `HPUB ${ctl.subject} `;
		let blocked = peer.stallOn(marker);
		const parking = msg.park(member.parking, msg.body).then(
			() => "parked",
			() => "refused",
		);
		for (let i = 0; i < 5; i++) {
			expect(
				await Promise.race([blocked.then(() => "competing"), parking]),
			).toBe("competing");
			const current = present(
				await harness.jsm.streams.getMessage(ctl.stream.name, {
					last_by_subj: ctl.subject,
				}),
			);
			await harness.js.publish(ctl.subject, current.data, {
				expect: { streamName: ctl.stream.name, lastSequence: current.seq },
				retries: 1,
			});
			peer.resume();
			if (i < 4) blocked = peer.stallOn(marker);
		}
		expect(await parking).toBe("parked");
		await msg.ack();
		expect(
			(await topology.inspectConsumer(harness.jsm, member)).ack_floor
				.stream_seq,
		).toBe(1);
		expect(
			(await topology.inspectStream(harness.jsm, member.parking)).state
				.messages,
		).toBe(1);
	} finally {
		peer.resume();
		release.resolve();
	}
});

it("retires an unclaimed grant after losing its native allocation reply", async () => {
	const generation = uniqueTopic();
	await using harness = await NatsHarness.start("shared", { generation });
	const sub = new Subscription({
		...parkingSubscription(uniqueTopic()),
		parkingRetry: { maxPending: 1, attemptTimeoutMs: 250 },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: 30000,
	});
	const member = topology.manifest.requireSubscription(sub);
	const ctl = addressFor(member.parking, generation, "control");
	const peer = await harness.proxy();
	const broker = await harness.startBroker({ servers: peer.url });
	const result = Promise.withResolvers<string>();
	const handle = await broker.consume(sub, async (msg) => {
		result.resolve(await present(msg.disposition).begin());
	});
	try {
		const lost = peer.dropRepliesAfter(`HPUB ${ctl.subject} `);
		await broker.publish(sub.topic, Uint8Array.of(9));
		await lost;
		const grants = async () =>
			JSON.parse(
				present(
					await harness.jsm.streams.getMessage(ctl.stream.name, {
						last_by_subj: ctl.subject,
					}),
				).string(),
			).grants;
		expect(await grants()).toMatchObject([{ units: 1 }]);
		expect(await result.promise).toBe("held");
		peer.resume();
		await handle.stop();
		await waitFor(async () => (await grants()).length === 0, { timeout: 2500 });
		expect(
			(await topology.inspectConsumer(harness.jsm, member)).num_ack_pending,
		).toBe(1);
	} finally {
		peer.resume();
	}
});
