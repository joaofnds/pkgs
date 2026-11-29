import { expect, it } from "bun:test";
import {
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient, WatchError } from "redis";
import { RedisParkingOperator } from "../src/operator";
import { parkingFenceKey, parkingRecordKey } from "../src/redis-parking-keys";
import { getIncident } from "../src/redis-parking-native";
import { parkingSourceHash } from "../src/redis-parking-original";
import { RedisParkingRowError } from "../src/redis-parking-row-error";
import { BrokerHarness, REDIS_URL } from "./support/harness";
import { observedSlot } from "./support/parking-slot";

it("Redis WATCH on a stream alone cannot fence XACK from a forced pending-owner transfer", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "ship" }] });
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		group = h.addresses.group(m, "");
	const id = String(await h.maint.xAdd(stream, "*", { payload: "control" }));
	await h.maint.xReadGroup(group, "first", [{ key: stream, id: ">" }]);
	const independent = createClient({ url: REDIS_URL, RESP: 2 });
	await independent.connect();
	try {
		await independent.watch(stream);
		expect(
			(await independent.xPendingRange(stream, group, id, id, 1))[0].consumer,
		).toBe("first");
		await h.maint.xClaim(stream, group, "second", 0, id);
		const replies = await independent.multi().xAck(stream, group, id).exec();
		expect(replies.map(Number)).toEqual([1]);
		expect(
			await independent.xPendingRange(stream, group, id, id, 1),
		).toHaveLength(0);
	} finally {
		await independent.close();
	}
});

it("a zero XACK result does not undo a sibling receipt deletion in Redis EXEC", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "ship" }] });
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		group = h.addresses.group(m, "");
	const id = String(await h.maint.xAdd(stream, "*", { payload: "control" })),
		key = h.addresses.parkingState(m.parking);
	await h.maint.xReadGroup(group, "owner", [{ key: stream, id: ">" }]);
	await h.maint.hSet(key, "control", "receipt");
	const replies = await h.maint
		.multi()
		.xAck(stream, group, "0-1")
		.hDel(key, "control")
		.exec();
	expect(replies.map(Number)).toEqual([0, 1]);
	expect(await h.maint.xPendingRange(stream, group, id, id, 1)).toHaveLength(1);
	expect(await h.maint.hGet(key, "control")).toBeNull();
});

it("Redis refuses a watched late EXEC after its server-timed attempt fence expires", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "ship" }] });
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.parking),
		fence = `${h.addresses.parkingState(m.parking)}:attempt`;
	const writer = createClient({ url: REDIS_URL, RESP: 2 });
	await writer.connect();
	try {
		await h.maint.set(fence, "owner", {
			expiration: { type: "PX", value: 250 },
		});
		await writer.watch(fence);
		expect(await writer.get(fence)).toBe("owner");
		await Bun.sleep(300);
		await expect(
			writer.multi().xAdd(stream, "*", { payload: "late" }).exec(),
		).rejects.toBeInstanceOf(WatchError);
		expect(await h.maint.xLen(stream)).toBe(0);
	} finally {
		await writer.close();
	}
});

it("a registered handler's delayed XACK cannot clear the successor's PEL after the independent delivery fence expires", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		members: [{ name: "ship", execution: { slots: 1 } }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, ""),
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "worker",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	app.on(member, {
		async handle() {
			entered.resolve();
			await release.promise;
		},
	});
	await app.start();
	try {
		await app.emit(member.topic.name, "held");
		await entered.promise;
		const [original] = await h.maint.xPendingRange(stream, group, "-", "+", 1);
		const state = h.addresses.parkingState(member.parking);
		const fence = parkingFenceKey(
			state,
			(await observedSlot(h, state, `live:${original.id}`)).slot,
		);
		expect(await h.maint.pTTL(fence)).toBeGreaterThan(0);
		// Tighten only this fixture's already-issued native fence before WATCH.
		await h.maint.pExpire(fence, 300);
		const held = proxy.stallOn("$4\r\nXACK\r\n");
		release.resolve();
		await waitForResult(held, "registered native XACK");
		await waitFor(async () => (await h.maint.exists(fence)) === 0);
		await h.maint.xClaim(stream, group, "successor", 0, original.id);
		proxy.resume();
		await waitFor(() => probe.ackFailedCalls.length === 1);
		expect(
			String(
				(
					await h.maint.xPendingRange(
						stream,
						group,
						original.id,
						original.id,
						1,
					)
				)[0].consumer,
			),
		).toBe("successor");
		expect(probe.processedCalls).toHaveLength(0);
	} finally {
		release.resolve();
		proxy.resume();
		await app.stop();
	}
});

it("inspects 64 occupied parking slots with one physical command in flight", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "ship" }],
		transport: { settlement: { maxCount: 1 } },
	});
	const member = h.manifest.topics[0].subscriptions[0];
	const state = h.addresses.parkingState(member.parking);
	const data: Record<string, string> = {};
	for (let slot = 0; slot < 64; slot++) {
		const op = `live:${slot + 1}-0`;
		data[`s:${slot}`] = op;
		await h.maint.hSet(parkingRecordKey(state, slot), {
			op,
			m: JSON.stringify({
				sourceHash: "0".repeat(64),
				slot,
				originalCount: 1,
				attempts: 1,
				totalAttempts: 1,
				limit: 1,
				issue: "missing",
				last: 1,
				next: 2,
				episode: 1,
				token: op,
			}),
		});
	}
	await h.maint.hSet(state, data);
	let inFlight = 0;
	let maximum = 0;
	const observation = await getIncident(
		{
			async sendCommand(args) {
				maximum = Math.max(maximum, ++inFlight);
				try {
					return await h.maint.sendCommand(args);
				} finally {
					inFlight--;
				}
			},
		},
		{ state, revision: h.registration.revision, limit: 64 },
	);
	expect(observation?.operation).toBe("live:1-0");
	expect(maximum).toBe(1);
});

const renewedTrial = {
	sourceHash: "0".repeat(64),
	slot: 0,
	originalCount: 1,
	attempts: 0,
	totalAttempts: 1,
	episode: 2,
	limit: 1,
	last: 10,
	next: 10,
	trial: true,
	token: null,
	issue: "unknown" as const,
};

async function parkedTrial() {
	const reclaim = { interval: 250, staggerMs: 0 };
	const h = await BrokerHarness.start({ reclaim, members: [{ name: "ship" }] });
	const member = h.manifest.topics[0].subscriptions[0],
		key = h.addresses.parkingState(member.parking),
		recordKey = parkingRecordKey(key, 0),
		operator = new RedisParkingOperator(
			h.maint,
			h.manifest,
			h.registration,
			reclaim,
		);
	await h.maint.hSet(key, "s:0", "live:1-0");
	await h.maint.hSet(recordKey, {
		op: "live:1-0",
		m: JSON.stringify(renewedTrial),
	});
	return {
		maint: h.maint,
		recordKey,
		inspect: () => operator.inspect(member, "live", "1-0"),
		[Symbol.asyncDispose]: () => h[Symbol.asyncDispose](),
	};
}

it("reads an operator's renewed trial", async () => {
	await using trial = await parkedTrial();
	expect(await trial.inspect()).toEqual(renewedTrial);
});

it.each([
	"{",
	"null",
	"[]",
	"{}",
	...[
		{ slot: -1 },
		{ slot: 64 },
		{ slot: 1 },
		{ sourceHash: "0".repeat(63) },
		{ sourceHash: "A".repeat(64) },
		{ originalCount: 0 },
		{ attempts: 2 },
		{ totalAttempts: -1 },
		{ episode: 0 },
		{ limit: 0 },
		{ next: "10" },
		{ last: null },
		{ untilMs: -1 },
		{ ends: 1.5 },
		{ token: {} },
		{ principal: 0 },
		{ issue: "failed" },
		{ position: 12 },
		{ target: "*" },
		{ incident: 9 },
		{ trial: 1 },
		{ template: "true" },
		{ position: "2-0" },
	].map((fields) => JSON.stringify({ ...renewedTrial, ...fields })),
])("refuses and keeps parking metadata %s", async (metadata) => {
	await using trial = await parkedTrial();
	await trial.maint.hSet(trial.recordKey, "m", metadata);

	await expect(trial.inspect()).rejects.toBeInstanceOf(RedisParkingRowError);

	expect(String(await trial.maint.hGet(trial.recordKey, "m"))).toBe(metadata);
});

it.each([
	["a revision from another registration", { revision: "another" }],
	["a malformed operation", { op: "live:unparsable" }],
])("refuses a parking record carrying %s", async (_, fields) => {
	await using trial = await parkedTrial();
	await trial.maint.hSet(trial.recordKey, fields);

	await expect(trial.inspect()).rejects.toBeInstanceOf(RedisParkingRowError);
});

it("refuses a parking record key that holds another type", async () => {
	await using trial = await parkedTrial();
	await trial.maint.del(trial.recordKey);
	await trial.maint.set(trial.recordKey, "foreign");

	await expect(trial.inspect()).rejects.toBeInstanceOf(RedisParkingRowError);
});

it("retains both native charges when the settled source's row points at its peer", async () => {
	const reclaim = { interval: 250, staggerMs: 0 };
	await using h = await BrokerHarness.start({
		reclaim,
		members: [{ name: "ship" }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		key = h.addresses.parkingState(member.parking),
		op = new RedisParkingOperator(h.maint, h.manifest, h.registration, reclaim);
	const row = {
		sourceHash: "0".repeat(64),
		slot: 1,
		originalCount: 1,
		attempts: 0,
		totalAttempts: 0,
		episode: 1,
		limit: 1,
		next: 1,
		last: 1,
	};
	const charges = { "s:0": "live:1-0", "s:1": "live:2-0" };
	await h.maint.hSet(key, charges);
	for (const slot of [0, 1])
		await h.maint.hSet(parkingRecordKey(key, slot), {
			op: `live:${slot + 1}-0`,
			m: JSON.stringify(row),
			v: "before-handler",
		});
	await expect(op.forgetSettled(member, "live", "1-0")).rejects.toMatchObject({
		reason: "refused",
	});
	expect((await h.maint.hmGet(key, Object.keys(charges))).map(String)).toEqual(
		Object.values(charges),
	);
	await h.maint.hSet(
		parkingRecordKey(key, 0),
		"m",
		JSON.stringify({ ...row, slot: 0 }),
	);
	expect(await op.forgetSettled(member, "live", "1-0")).toBe(true);
	expect(
		(await h.maint.hmGet(key, ["s:0", "s:1"])).map((v) =>
			v === null ? null : String(v),
		),
	).toEqual([null, "live:2-0"]);
	expect(await h.maint.hGet(parkingRecordKey(key, 0), "m")).toBeNull();
	expect(String(await h.maint.hGet(parkingRecordKey(key, 1), "m"))).toBe(
		JSON.stringify(row),
	);
});

it("continues consuming when a confirmed source is retired during the sweeper's ownership check", async () => {
	const reclaim = { interval: 250, staggerMs: 0 };
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		reclaim,
		redis: { url: proxy.url },
		members: [{ name: "ship" }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		key = h.addresses.parkingState(member.parking),
		op = new RedisParkingOperator(h.maint, h.manifest, h.registration, reclaim),
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "worker",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe,
	});
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const subscription = app.on(member, {
		async handle(event) {
			if (event.payload === "invalid")
				throw new PermanentFailure("closed order");
			entered.resolve();
			await release.promise;
		},
	});
	const stream = h.stream(member.topic),
		group = h.addresses.group(member, "");
	const id = String(await h.maint.xAdd(stream, "*", { payload: "fixture" }));
	const expected = await h.maint.xReadGroup(
		group,
		"independent",
		[{ key: stream, id: ">" }],
		{ COUNT: 1 },
	);
	if (!expected) throw new Error("Control did not acquire source");
	expect(await h.maint.xAck(stream, group, id)).toBe(1);

	await app.start();
	try {
		await app.emit(member.topic.name, "accepted");
		await waitForResult(
			entered.promise,
			"ordinary handler holding its parking slot",
		);
		const slot = Number((await h.maint.hGet(key, "s:1")) === null ? 1 : 2);
		const fullOp = `live:${id}`,
			field = `s:${slot}`;
		const readingSlot = proxy.stallOn(
			`$4\r\nHGET\r\n$${Buffer.byteLength(key)}\r\n${key}\r\n$${field.length}\r\n${field}\r\n`,
		);
		await h.maint.hSet(parkingRecordKey(key, slot), {
			op: fullOp,
			m: JSON.stringify({
				slot,
				sourceHash: parkingSourceHash({ body: Buffer.from("fixture") }),
				originalCount: 1,
				attempts: 0,
				totalAttempts: 0,
				episode: 1,
				limit: 1,
				last: 1,
				next: 1,
			}),
			v: "before-handler",
		});
		await h.maint.hSet(key, field, fullOp);
		await waitForResult(
			readingSlot,
			"sweeper reading an already settled source",
		);
		expect(await op.forgetSettled(member, "live", id)).toBe(true);
		proxy.resume();
		release.resolve();
		await app.emit(member.topic.name, "invalid");
		await waitFor(
			() =>
				probe.processedCalls.length === 1 &&
				probe.deadLetteredCalls.length === 1,
		);
		expect(subscription.state.status).toBe("running");
		expect(probe.handlerInvocations).toHaveLength(2);
		expect(probe.ackFailedCalls).toHaveLength(0);
		expect(await h.maint.xLen(h.stream(member.parking))).toBe(1);
	} finally {
		release.resolve();
		proxy.resume();
		await app.stop();
	}
});

it("retires a muted parking operator connection and refuses further WATCH operations", async () => {
	const reclaim = { interval: 250, staggerMs: 0 };
	await using h = await BrokerHarness.start({
		reclaim,
		members: [{ name: "ship" }],
	});
	const member = h.manifest.topics[0].subscriptions[0];
	using proxy = await FaultProxy.start(REDIS_URL);
	const client = createClient({ url: proxy.url, RESP: 2 });
	await client.connect();
	try {
		const op = new RedisParkingOperator(
			client,
			h.manifest,
			h.registration,
			reclaim,
		);
		const muted = proxy.dropRepliesAfter("$5\r\nHMGET\r\n");
		const started = performance.now();
		const pending = op.incident(member).catch((e) => e);
		await waitForResult(muted, "muted native administrative reply");
		expect(await pending).toBeInstanceOf(Error);
		expect(performance.now() - started).toBeLessThan(12000);
		expect(client.isOpen).toBe(false);
		await waitFor(() => proxy.activeConnections === 0);
		await expect(op.incident(member)).rejects.toThrow("retired");
	} finally {
		proxy.resume();
		if (client.isOpen) await client.close();
	}
});
