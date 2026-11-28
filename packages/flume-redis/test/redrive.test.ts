import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeadLetter,
	DeliveryMode,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
} from "@joaofnds/flume";
import {
	ParkingOperator,
	ReplayIntentStore,
	replayBodyHash,
} from "@joaofnds/flume/operator";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { RedisStreamsBroker } from "../src";
import { BrokerHarness, REDIS_URL } from "./support/harness";
import { runtimeUser } from "./support/runtime-user";

async function relayPrincipal(h: BrokerHarness, destination: string) {
	const user = await runtimeUser(h.maint, h.manifest, h.registration);
	const writer = new RedisStreamsBroker({
		manifest: h.manifest,
		registration: h.registration,
		reclaim: { interval: 250 },
		redis: { url: REDIS_URL, username: user.username, password: user.password },
	});
	try {
		await h.maint.sendCommand([
			"ACL",
			"SETUSER",
			user.username,
			"clearselectors",
			`(+xadd ~${destination})`,
		]);
		await writer.connect();
		return {
			transport: writer.parkingTransport(),
			async [Symbol.asyncDispose]() {
				try {
					await writer.close();
				} finally {
					await user.close();
				}
			},
		};
	} catch (error) {
		await writer.close();
		await user.close();
		throw error;
	}
}

function frame() {
	const id = new EventId({ producer: "orders", value: "17" });
	return {
		id: id.key(),
		body: new Envelope({
			id,
			dispatchedAt: new Date(42),
			payload: new JsonCodec().encode("shipment"),
		}).toBytes(),
	};
}

function journal() {
	const dir = mkdtempSync(join(tmpdir(), "flume-redis-parking-"));
	return {
		dir,
		[Symbol.dispose]() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

it("redrives the parked ship effect without publishing the same envelope to audit", async () => {
	await using h = await BrokerHarness.start({
		members: [
			{ name: "ship", namespace: "orders", execution: { slots: 1 } },
			{ name: "audit", namespace: "orders" },
		],
	});
	const ship = h.manifest.topics[0].subscriptions.find(
			(m) => m.name === "ship",
		),
		audit = h.manifest.topics[0].subscriptions.find((m) => m.name === "audit");
	if (!ship || !audit) throw new Error("missing ship or audit fixture");
	const probe = new FakeProbe(),
		app = new Flume({
			broker: h.broker,
			namespace: "orders",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
	const handled: string[] = [];
	let fail = true;
	app.on(ship, {
		async handle(event) {
			handled.push(`ship:${event.id}`);
			if (fail) throw new PermanentFailure("missing shipment");
		},
	});
	app.on(audit, {
		async handle(event) {
			handled.push(`audit:${event.id}`);
		},
	});
	await using sender = await relayPrincipal(
		h,
		h.addresses.replay(ship.parking),
	);
	const parking = ship.parking,
		transport = sender.transport,
		original = frame();
	using db = journal();
	const operator = new ParkingOperator(
		transport,
		ReplayIntentStore.open(db.dir),
	);
	try {
		await app.start();
		await h.maint.xAdd(h.stream(parking), "*", { garbage: "bad fields" });
		await h.broker.publish(ship.topic, original.body);
		await waitFor(
			() =>
				probe.deadLetteredCalls.length === 1 &&
				probe.processedCalls.length === 1,
		);
		const page = await operator.list(parking, undefined, 1);
		expect(page.entries.map((r) => r.status)).toEqual(["invalid"]);
		const page2 = await operator.list(parking, page.next, 1);
		const [row] = page2.entries;
		if (row.status !== "ready")
			throw new Error("expected a verified parked shipment");
		const requestId = operator.newRequestId();
		const accepted = await operator.accept(parking, row.event, requestId);
		await h.maint.xDel(h.stream(parking), row.event.position);
		const reopened = new ParkingOperator(
			transport,
			ReplayIntentStore.open(db.dir),
		);
		expect((await reopened.accept(parking, row.event, requestId)).id).toBe(
			accepted.id,
		);
		await reopened.relay(parking, accepted.id);
		await waitFor(() => probe.deadLetteredCalls.length === 2);
		const parked = await h.entries(parking);
		const again = DeadLetter.parse(parked[parked.length - 1].payload);
		expect(again.details.replayId).toBe(accepted.id);
		expect(again.originalId).toBe(original.id);
		const rows = await reopened.list(parking);
		const next = rows.entries.find((r) => r.status === "ready");
		if (next?.status !== "ready")
			throw new Error("expected a re-parked replay");
		expect(next.event.episode).not.toBe(row.event.episode);
		const retry = await reopened.accept(
			parking,
			next.event,
			reopened.newRequestId(),
		);
		fail = false;
		await reopened.relay(parking, retry.id);
		await reopened.relay(parking, retry.id);
		await waitFor(() => probe.processedCalls.length === 2);
		expect(handled.filter((id) => id === `ship:${original.id}`)).toHaveLength(
			3,
		);
		expect(handled.filter((id) => id === `audit:${original.id}`)).toHaveLength(
			1,
		);
		expect(await h.maint.xLen(h.stream(ship.topic))).toBe(1);
		expect(await h.maint.xLen(h.addresses.replay(audit.parking))).toBe(0);
		const entries = await h.maint.xRange(h.addresses.replay(parking), "-", "+");
		expect(
			entries?.map((r) => [r.message.payload, String(r.message.replayId)]),
		).toEqual([
			[Buffer.from(original.body), accepted.id],
			[Buffer.from(original.body), retry.id],
		]);
	} finally {
		await app.stop();
	}
});

it("delivers a broadcast replay only to the registered target incarnation", async () => {
	await using operator = await BrokerHarness.start({
		members: ["east", "west"].map((instanceId) => ({
			name: "ship",
			namespace: "orders",
			delivery: DeliveryMode.Broadcast,
			instanceId,
			execution: { slots: 1 },
		})),
	});
	const fixtures = new AsyncDisposableStack();
	using db = journal();
	try {
		const seen: string[] = [];
		for (const member of operator.manifest.topics[0].subscriptions) {
			const h = fixtures.use(
				await BrokerHarness.start({
					manifest: operator.manifest,
					registration: operator.registration,
					instanceId: member.instanceId,
				}),
			);
			const app = new Flume({
				broker: h.broker,
				namespace: "orders",
				codec: new JsonCodec(),
				clock: new SystemClock(),
				probe: new FakeProbe(),
			});
			fixtures.defer(() => app.stop());
			app.on(member, {
				async handle(event) {
					seen.push(`${member.instanceId}:${event.id}`);
				},
			});
			await app.start();
		}
		const member = operator.manifest.topics[0].subscriptions.find(
			(m) => m.instanceId === "east",
		);
		if (!member) throw new Error("missing east fixture");
		const original = frame();
		await operator.broker.publish(
			member.parking,
			new DeadLetter({
				body: original.body,
				details: {
					destination: member.parking.key(),
					source: { cause: "attempts-exhausted", eventId: original.id },
					parkedAt: new Date(),
					deliveryCount: 6,
					handlerInvoked: false,
				},
			}).toBytes(),
		);
		await using sender = await relayPrincipal(
			operator,
			operator.addresses.replay(member.parking),
		);
		const parking = new ParkingOperator(
			sender.transport,
			ReplayIntentStore.open(db.dir),
		);
		const [row] = (await parking.list(member.parking)).entries;
		if (row.status !== "ready") throw new Error("expected east parking");
		const accepted = await parking.accept(
			member.parking,
			row.event,
			parking.newRequestId(),
		);
		await parking.relay(member.parking, accepted.id);
		await waitFor(() => seen.length === 1);
		expect(seen).toEqual([`east:${original.id}`]);
		expect(await operator.maint.xLen(operator.stream(member.topic))).toBe(0);
		const west = operator.manifest.topics[0].subscriptions.find(
			(m) => m.instanceId === "west",
		);
		if (!west) throw new Error("missing west fixture");
		expect(
			await operator.maint.xLen(operator.addresses.replay(west.parking)),
		).toBe(0);
	} finally {
		await fixtures.disposeAsync();
	}
});

it("uses separate native permissions for the durable live outbox and member replay", async () => {
	await using h = await BrokerHarness.start({ members: [{ name: "ship" }] });
	const member = h.manifest.topics[0].subscriptions[0],
		original = frame();
	await using live = await relayPrincipal(h, h.stream(member.topic));
	using db = journal();
	const store = ReplayIntentStore.open(db.dir);
	const request = {
		requestId: "outbox-1",
		episode: "order-17",
		eventId: original.id,
		bodyHash: replayBodyHash(original.body),
	};
	const accepted = store.accept(
		{ ...request, destination: member.topic.key() },
		original.body,
	);
	await store.relay(
		(attempt) => live.transport.sendLive(member.topic, attempt),
		accepted.id,
	);
	expect(store.get(accepted.id)).toMatchObject({
		attempts: 1,
		state: "confirmed",
	});
	const [row] = (await h.maint.xRange(h.stream(member.topic), "-", "+")) ?? [];
	expect(Object.keys(row.message)).toEqual(["payload"]);
	expect(row.message.payload).toEqual(Buffer.from(original.body));
	const denied = store.accept(
		{ ...request, destination: member.parking.key() },
		original.body,
	);
	await store.relay(
		(attempt) => live.transport.send(member.parking, attempt),
		denied.id,
	);
	expect(store.get(denied.id)).toMatchObject({
		attempts: 1,
		lastOutcome: "rejected",
		possiblePublication: false,
	});
	expect(await h.maint.xLen(h.addresses.replay(member.parking))).toBe(0);
});
