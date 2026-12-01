import { expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveredMessage,
	DeliveryAdmission,
	Flume,
	JsonCodec,
	JsonRecord,
	PermanentFailure,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src/redis-streams-broker";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

function subscription(fixture: BrokerHarness) {
	const member = fixture.manifest.topics[0].subscriptions[0];
	return new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
}

it("refuses a per-message delay offered by a raw consumer while leaving the entry pending", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "h" }] });
	const sub = subscription(h);
	const received = Promise.withResolvers<DeliveredMessage>();
	const running = await h.broker.consume(sub, async (msg) => {
		received.resolve(msg);
	});
	try {
		await h.broker.publish(sub.topic, Buffer.from("payload"));
		const msg = await received.promise;
		await expect(msg.nack(750)).rejects.toMatchObject({
			reason: "unsupported-capability",
		});
		await msg.nack();
		expect(
			(await h.maint.xPending(h.stream(sub.topic), h.group("orders", "h")))
				.pending,
		).toBe(1);
	} finally {
		await running.stop();
	}
});

it.each([
	{ kind: "fresh", failure: "handler" },
	{ kind: "reclaimed", failure: "ack" },
	{ kind: "fresh", failure: "park" },
] as const)(
	"retains two slots across a $kind $failure failure and held siblings",
	async ({ kind, failure }) => {
		const admission = new DeliveryAdmission();
		await using h = await BrokerHarness.start({
			admission,
			readCount: 2,
			members: [{ name: "h", execution: { slots: 2 } }],
		});
		const sub = subscription(h),
			stream = h.stream(sub.topic),
			group = h.group("orders", "h");
		for (const body of ["hold", "reject"])
			await h.broker.publish(sub.topic, Buffer.from(body));
		if (kind === "reclaimed") {
			await h.maint.xReadGroup(group, "old", [{ key: stream, id: ">" }], {
				COUNT: 2,
			});
			await h.makePendingEligible("orders", group);
		}
		for (const body of ["next", "tail"])
			await h.broker.publish(sub.topic, Buffer.from(body));
		const release = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<unknown>();
		const seen: string[] = [];
		let live = 0,
			peak = 0;
		try {
			await h.broker.consume(sub, async (message) => {
				const body = Buffer.from(message.body).toString();
				seen.push(body);
				peak = Math.max(peak, ++live);
				try {
					if (body === "reject") {
						try {
							switch (failure) {
								case "handler":
									throw new Error("broken neighbor");
								case "ack":
									await h.maint.xAck(stream, group, message.id);
									await message.ack();
									break;
								case "park": {
									const parking = h.manifest.topics[0].subscriptions[0].parking;
									await h.maint.del(h.stream(parking));
									await message.park(parking, Buffer.from("retained bytes"));
									break;
								}
							}
							failed.resolve(undefined);
						} catch (cause) {
							failed.resolve(cause);
							throw cause;
						}
					}
					await release.promise;
					await message.ack();
				} finally {
					live--;
				}
			});
			await waitFor(
				() => seen.includes("next") && admission.snapshot().waiters === 1,
			);

			const expected = {
				handler: { message: "broken neighbor" },
				ack: { name: "SettlementUnconfirmedError" },
				park: { name: "PublishOutcomeError", outcome: "rejected" },
			};
			expect(await failed.promise).toMatchObject(expected[failure]);
			expect(seen).toEqual(["hold", "reject", "next"]);
			expect(live).toBe(2);
			expect((await h.broker.sampleSaturation()).admission.bytes).toBe(
				2 * 65536,
			);
			release.resolve();
			await waitFor(() => seen.includes("tail"));
			expect(peak).toBe(2);
		} finally {
			release.resolve();
		}
	},
);

it("leaves the replacement's pending count intact after the old execution lease expires", async () => {
	let now = 0;
	const admission = new DeliveryAdmission({
		now: () => now,
		random: Math.random,
		after: () => () => {},
	});
	await using h = await BrokerHarness.start({
		admission,
		readCount: 1,
		members: [{ name: "h" }],
	});
	const sub = subscription(h),
		group = h.group("orders", "h"),
		stream = h.stream(sub.topic);
	const first = Promise.withResolvers<DeliveredMessage>(),
		release = Promise.withResolvers<void>();
	try {
		await h.broker.consume(sub, async (msg) => {
			first.resolve(msg);
			await release.promise;
		});
		await h.broker.publish(sub.topic, Buffer.from("held"));
		const old = await first.promise;
		now += 30001;
		await h.makePendingEligible("orders", group);
		await h.maint.xAutoClaim(stream, group, "successor", 30000, "0", {
			COUNT: 1,
		});
		await expect(old.ack()).rejects.toBeInstanceOf(SettlementUnconfirmedError);
		const [entry] = await h.maint.xPendingRange(
			stream,
			group,
			old.id,
			old.id,
			1,
		);
		expect([
			old.deliveryCount,
			String(entry.consumer),
			entry.deliveriesCounter,
		]).toEqual([1, "successor", 2]);
	} finally {
		release.resolve();
	}
});

it("parks an exhausted native count without a handler call, retaining the original after unconfirmed parking", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		members: [
			{
				name: "h",
				namespace: "orders",
				parkingRetry: { initialMs: 2, maximumMs: 2 },
			},
		],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe();
	const app = new Flume({
		namespace: "orders",
		broker: h.broker,
		probe,
		clock: new SystemClock(),
		codec: new JsonCodec(),
	});
	let calls = 0;
	app.on(member, {
		async handle() {
			calls++;
		},
	});
	const stream = h.stream(member.topic),
		group = h.group("orders", "h", { namespace: "orders" });
	await app.emit("orders", new JsonRecord([["n", 1]]));
	const [record] = await h.entries("orders");
	await h.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }]);
	for (let i = 0; i < 4; i++)
		await h.maint.xClaim(stream, group, "earlier", 0, record.id);
	expect(await h.pendingCount("orders", group, record.id)).toBe(5);
	await h.makePendingEligible("orders", group);
	const verification = proxy.stallOn("XPENDING");
	try {
		await app.start();
		await verification;
		const parking = h.stream(member.parking);
		const saved = `${parking}:saved`;
		await h.maint.rename(parking, saved);
		proxy.resume();
		await waitFor(() => probe.settlementFailedCalls.length > 0);
		expect(await h.pendingCount("orders", group, record.id)).toBe(6);
		await h.maint.rename(saved, parking);
		await h.makePendingEligible("orders", group);
		await waitFor(() => probe.deadLetteredCalls.length === 1);
		const [parked] = await h.entries(member.parking);
		const dead = DeadLetter.parse(parked.payload);
		expect(dead.details).toMatchObject({
			source: { cause: "attempts-exhausted" },
			deliveryCount: 6,
			handlerInvoked: false,
		});
		expect(calls).toBe(0);
		expect(await h.pendingCount("orders", group, record.id)).toBe(0);
	} finally {
		proxy.resume();
		await app.stop();
	}
});

it("delivers a bounded existing record with ancillary fields and exactly one payload", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "worker" }] });
	const sub = subscription(h);
	const body = Buffer.from([0, 255, 7]);
	const received = Promise.withResolvers<Uint8Array>();
	await h.broker.consume(sub, async (message) => {
		await message.ack();
		received.resolve(message.body);
	});
	const id = await h.maint.xAdd(h.stream(sub.topic), "*", {
		job: "existing",
		payload: body,
	});
	expect(Buffer.from(await received.promise)).toEqual(body);
	expect(
		await h.pendingCount(
			sub.topic.name,
			h.group(sub.topic.name, sub.name),
			String(id),
		),
	).toBe(0);
});

it("quarantines the original binary fields and keeps a healthy neighbor moving", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "h", namespace: "jobs" }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe();
	const app = new Flume({
		namespace: "jobs",
		broker: h.broker,
		probe,
		clock: new SystemClock(),
		codec: new JsonCodec(),
	});
	let calls = 0;
	app.on(member, {
		async handle() {
			calls++;
		},
	});
	const fields = [
		Buffer.from([255]),
		Buffer.from([0, 1]),
		Buffer.from([255]),
		Buffer.from([2]),
	];
	const id = String(
		await h.maint.sendCommand(["XADD", h.stream(member.topic), "*", ...fields]),
	);
	await app.emit("orders", new JsonRecord([["healthy", true]]));
	try {
		await app.start();
		await waitFor(() => calls === 1 && probe.deadLetteredCalls.length === 1);
		const [entry] = await h.entries(member.parking);
		const dead = DeadLetter.parse(entry.payload);
		expect(dead.details.source).toEqual({
			cause: "invalid-envelope",
			brokerId: id,
			provenance: {
				generation: h.manifest.generation,
				position: id,
				route: "live",
				format: "redis-fields",
			},
		});
		expect([...dead.body]).toEqual([
			0, 0, 0, 1, 255, 0, 0, 0, 2, 0, 1, 0, 0, 0, 1, 255, 0, 0, 0, 1, 2,
		]);
		expect(
			(await h.broker.parkingTransport().page(member.parking)).entries.map(
				(row) => row.position,
			),
		).toEqual([entry.id]);
	} finally {
		await app.stop();
	}
});

it("parks a reclaimed malformed entry and handles each reclaimed neighbor once", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "h", namespace: "jobs" }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		probe = new FakeProbe();
	const app = new Flume({
		namespace: "jobs",
		broker: h.broker,
		probe,
		clock: new SystemClock(),
		codec: new JsonCodec(),
	});
	app.on(member, { async handle() {} });
	const stream = h.stream(member.topic),
		group = h.group("orders", "h", { namespace: "jobs" });
	await app.emit("orders", new JsonRecord([["n", 1]]));
	const malformed = String(
		await h.maint.xAdd(stream, "*", { job: "no payload" }),
	);
	await app.emit("orders", new JsonRecord([["n", 2]]));
	const good = (await h.entries("orders"))
		.map((entry) => entry.id)
		.filter((id) => id !== malformed);
	await h.maint.xReadGroup(group, "crashed", [{ key: stream, id: ">" }]);
	await h.makePendingEligible("orders", group);
	try {
		await app.start();

		await waitFor(
			() =>
				probe.processedCalls.length === 2 &&
				probe.deadLetteredCalls.length === 1,
		);

		expect(probe.handlerInvocations.map((msg) => msg.id).sort()).toEqual(
			[...good].sort(),
		);
		expect(probe.processedCalls.map(({ msg }) => msg.id).sort()).toEqual(
			[...good].sort(),
		);
		const parked = await h.entries(member.parking);
		expect(parked).toHaveLength(1);
		expect(DeadLetter.parse(parked[0].payload).details).toMatchObject({
			source: { cause: "invalid-envelope", brokerId: malformed },
			deliveryCount: 2,
		});
		expect(
			await Promise.all(
				[...good, malformed].map((id) => h.pendingCount("orders", group, id)),
			),
		).toEqual([0, 0, 0]);
	} finally {
		await app.stop();
	}
});

it("bounds in-flight deliveries by the member slots around a rejected malformed entry mid-batch", async () => {
	const admission = new DeliveryAdmission();
	const probe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{ admission, members: [{ name: "h", execution: { slots: 3 } }] },
		probe,
	);
	const sub = subscription(h),
		stream = h.stream(sub.topic),
		group = h.group("orders", "h");
	const ids: string[] = [];
	const entries: Record<string, string>[] = [
		{ payload: "first" },
		{ job: "malformed" },
		{ payload: "second" },
		{ payload: "last" },
	];
	for (const fields of entries)
		ids.push(String(await h.maint.xAdd(stream, "*", fields)));
	const [first, malformed, second, last] = ids;
	const release = Promise.withResolvers<void>();
	const seen: string[] = [];
	let live = 0,
		peak = 0;
	try {
		await h.broker.consume(sub, async (message) => {
			seen.push(message.id);
			peak = Math.max(peak, ++live);
			try {
				await release.promise;
				if (message.invalidFrame) throw message.invalidFrame.cause;
				await message.ack();
			} finally {
				live--;
			}
		});
		await waitFor(
			() => seen.length === 3 && admission.snapshot().waiters === 1,
		);
		expect(seen).toEqual([first, malformed, second]);
		expect(admission.snapshot().slots).toBe(3);

		release.resolve();
		await waitFor(() => seen.includes(last) && live === 0);

		expect(peak).toBe(3);
		expect(
			await Promise.all(
				[first, second, last].map((id) => h.pendingCount("orders", group, id)),
			),
		).toEqual([0, 0, 0]);
		expect(probe.deliveryIssues).toEqual([
			{ stream, group, id: malformed, reason: "dispatch-failed" },
		]);
	} finally {
		release.resolve();
	}
});

it("reports the IDs Redis drops during a reclaim scan after an external trim", async () => {
	const probe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{ members: [{ name: "h" }] },
		probe,
	);
	const sub = subscription(h),
		stream = h.stream(sub.topic),
		group = h.group("orders", "h");
	const id = await h.maint.xAdd(stream, "*", { payload: "lost" });
	await h.maint.xReadGroup(group, "old", [{ key: stream, id: ">" }]);
	await h.broker.consume(sub, async (msg) => msg.ack());

	await h.maint.xDel(stream, id);

	await waitFor(() => probe.deliveryIssues.length === 1);
	expect(probe.deliveryIssues).toEqual([
		{ stream, group, id: String(id), reason: "trimmed-pending" },
	]);
});

it("rejects a delay hook before provisioning a Redis subscription", async () => {
	await expect(
		BrokerHarness.start({
			members: [{ name: "h", hookRevision: "policy-v2" }],
		}),
	).rejects.toMatchObject({
		name: "UnsupportedRetryDelayError",
		reason: "unsupported-capability",
	});
});

it("rejects an explicit logical lease that differs from the registered native idle", async () => {
	await expect(
		BrokerHarness.start({
			members: [{ name: "h", execution: { leaseMs: 42000 } }],
		}),
	).rejects.toMatchObject({
		reason: "manifest-mismatch",
		field: "redis.subscription.execution.leaseMs",
	});
});

it("preserves an oversized managed field and admits the next entry", async () => {
	const probe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{ members: [{ name: "h" }] },
		probe,
	);
	const sub = subscription(h),
		stream = h.stream(sub.topic);
	const id = await h.maint.xAdd(stream, "*", { payload: Buffer.alloc(65537) });
	await h.broker.publish(sub.topic, Buffer.from("valid"));
	const seen: string[] = [];
	await h.broker.consume(sub, async (msg) => {
		seen.push(Buffer.from(msg.body).toString());
		await msg.ack();
	});
	await waitFor(() => seen.length > 0);
	expect(seen).toEqual(["valid"]);
	expect(
		await h.pendingCount("orders", h.group("orders", "h"), String(id)),
	).toBe(1);
	expect(probe.deliveryIssues).toEqual([
		{
			stream,
			group: h.group("orders", "h"),
			id: String(id),
			reason: "oversized",
		},
	]);
});

it("holds one live application handler across three worker and broker incarnations", async () => {
	const memberName = "incarnation";
	await using fixture = await BrokerHarness.start({
		reclaim: {},
		members: [{ name: memberName, namespace: "p6", execution: { slots: 1 } }],
	});
	const member = fixture.manifest.topics[0].subscriptions[0];
	const held = Promise.withResolvers<AbortSignal>(),
		release = Promise.withResolvers<void>();
	const effects: string[] = [];
	const cleanup = new AsyncDisposableStack();
	function application(broker: RedisStreamsBroker) {
		const app = new Flume({
			namespace: "p6",
			broker,
			probe: new FakeProbe(),
			clock: new SystemClock(),
			codec: new JsonCodec(),
		});
		cleanup.defer(() => app.stop());
		return app;
	}
	async function successor(label: string) {
		const broker = new RedisStreamsBroker({
			redis: { url: REDIS_URL },
			manifest: fixture.manifest,
			registration: fixture.registration,
		});
		await broker.connect();
		cleanup.defer(() => broker.close());
		const app = application(broker);
		app.on(member, {
			async handle() {
				effects.push(label);
			},
		});
		await app.start();
		return { app, broker };
	}
	try {
		const old = application(fixture.broker);
		old.on(member, {
			async handle(_event, { signal }) {
				effects.push("old");
				held.resolve(signal);
				await release.promise;
			},
		});
		await old.start();
		await old.emit("orders", new JsonRecord([["one", 1]]));
		const signal = await held.promise;
		await old.stop();
		expect(signal.aborted).toBe(true);
		await fixture.broker.close();

		const unused = await successor("unused");
		await unused.app.emit("orders", new JsonRecord([["two", 2]]));
		await waitFor(() => DeliveryAdmission.shared.snapshot().waiters === 1);
		await unused.app.stop();
		await unused.broker.close();
		await successor("new");
		await waitFor(() => DeliveryAdmission.shared.snapshot().waiters === 1);
		expect(effects).toEqual(["old"]);
		release.resolve();
		await waitFor(() => effects.includes("new"));
		expect(effects).toEqual(["old", "new"]);
	} finally {
		release.resolve();
		await cleanup.disposeAsync();
	}
});

it("spends a broker delivery without starting a callback after a paused read loses its dispatch budget", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	let now = 0;
	const admission = new DeliveryAdmission({
		now: () => now,
		random: Math.random,
		after: () => () => {},
	});
	const probe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{
			admission,
			redis: { url: proxy.url },
			readCount: 1,
			members: [{ name: "h" }],
		},
		probe,
	);
	const sub = subscription(h),
		stream = h.stream(sub.topic),
		group = h.group("orders", "h");
	const prepared = await h.broker.prepare(sub, async (msg) => {
		seen.push(msg.id);
		await msg.ack();
	});
	const seen: string[] = [];
	const blocked = proxy.stallOn("XREADGROUP");
	await prepared.activate();
	await blocked;
	const late = await h.maint.xAdd(stream, "*", { payload: "late" });
	now = 30001;
	const next = await h.maint.xAdd(stream, "*", { payload: "fresh" });
	proxy.resume();
	await waitFor(() => seen.includes(String(next)));
	expect(seen).toEqual([String(next)]);
	expect(await h.pendingCount("orders", group, String(late))).toBe(1);
	expect(probe.deliveryIssues).toContainEqual({
		stream,
		group,
		id: String(late),
		reason: "admission-refused",
		admission: "lease",
	});
});

it("reports nothing for a batch sibling refused because the first handler stopped its consumer, leaving the sibling pending", async () => {
	const probe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{ readCount: 2, members: [{ name: "h", execution: { slots: 2 } }] },
		probe,
	);
	const sub = subscription(h),
		stream = h.stream(sub.topic),
		group = h.group("orders", "h");
	const first = await h.maint.xAdd(stream, "*", { payload: "first" });
	const sibling = await h.maint.xAdd(stream, "*", { payload: "sibling" });
	const seen: string[] = [];
	const stopped = Promise.withResolvers<void>();
	const prepared = await h.broker.prepare(sub, async (msg) => {
		seen.push(msg.id);
		stopped.resolve(prepared.stop());
	});

	await prepared.activate();
	await stopped.promise;

	expect(seen).toEqual([String(first)]);
	expect(await h.pendingCount("orders", group, String(sibling))).toBe(1);
	expect(probe.deliveryIssues).toEqual([]);
});

it("parks an identified permanent failure on its first native delivery", async () => {
	await using h = await BrokerHarness.start({
		members: [{ name: "permanent", namespace: "p6" }],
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
	app.on(member, {
		async handle() {
			throw new PermanentFailure("unknown account");
		},
	});
	try {
		await app.start();
		await app.emit(member.topic.name, new JsonRecord([["account", 1]]));
		await waitFor(() => probe.deadLetteredCalls.length === 1);
		const [entry] = await h.entries(member.parking);
		expect(DeadLetter.parse(entry.payload).details).toMatchObject({
			source: { cause: "permanent-failure" },
			deliveryCount: 1,
			handlerInvoked: true,
		});
		expect(probe.handlerInvocations).toHaveLength(1);
	} finally {
		await app.stop();
	}
});

it("reports stalled health until a cancellation-ignoring handler releases the last slot", async () => {
	await using h = await BrokerHarness.start({
		members: [
			{
				name: "held",
				namespace: "p6",
				execution: { slots: 1, handlerDeadlineMs: 100 },
			},
			{ name: "other", namespace: "p6" },
		],
	});
	const [heldMember, other] = h.manifest.topics[0].subscriptions;
	const probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "p6",
		probe,
		codec: new JsonCodec(),
		clock: new SystemClock(),
	});
	const release = Promise.withResolvers<void>(),
		entered = Promise.withResolvers<AbortSignal>();
	let calls = 0;
	const health = app.on(heldMember, {
		async handle(_event, { signal }) {
			calls++;
			if (calls === 1) {
				entered.resolve(signal);
				await release.promise;
			}
		},
	});
	const sibling = app.on(other, { async handle() {} });
	try {
		await app.start();
		await app.emit("orders", new JsonRecord([["job", 1]]));
		const signal = await entered.promise;
		await waitFor(() => health.state.status === "stalled");
		expect(signal.aborted).toBe(true);
		expect(sibling.state.status).toBe("running");
		await app.emit("orders", new JsonRecord([["job", 2]]));
		expect(calls).toBe(1);
		release.resolve();
		await waitFor(() => calls === 2 && health.state.status === "running");
	} finally {
		release.resolve();
		await app.stop();
	}
});
