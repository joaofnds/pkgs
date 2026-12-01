import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
	Envelope,
	Flume,
	JsonCodec,
	SystemClock,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { addressFor } from "@joaofnds/flume-nats";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient, RESP_TYPES } from "redis";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisUrl,
} from "../benchmark/bench-endpoints";
import {
	type Deployment,
	declarationFor,
	openBroker,
	provisionNats,
	provisionRedis,
} from "../benchmark/bench-topology";
import {
	type CommittedOrderPosition,
	type OrderEffect,
	OrderService,
	orders,
} from "../examples/order-service";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";

type Fault =
	"order-committed" | "reserved" | "admitted" | "lost-reply" | "confirm";
async function relay(
	directory: string,
	deployment: Deployment,
	fault: Fault,
	fixedTime?: number,
) {
	const child = spawn(
		process.execPath,
		[
			require.resolve("./host-outbox-relay"),
			directory,
			fault,
			...(fixedTime === undefined ? [] : [String(fixedTime)]),
		],
		{
			stdio: ["pipe", "pipe", "inherit"],
			timeout: 10000,
			killSignal: "SIGKILL",
		},
	);
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		output += chunk;
	});
	const finished = once(child, "close");
	child.stdin.end(JSON.stringify(deployment));
	const [code, signal] = await finished;
	if (
		fault === "order-committed" ||
		fault === "reserved" ||
		fault === "admitted"
	) {
		assert.equal(signal, "SIGKILL");
		assert.equal(output.trim(), fault);
		return 0;
	}
	assert.equal(code, 0);
	const result = JSON.parse(output);
	assert.ok(result.count === 0 || result.count === 1);
	return Number(result.count);
}

async function provision(
	system: Deployment["system"],
	effects: readonly OrderEffect[],
) {
	const declaration = declarationFor([
		{
			name: orders.name,
			subscriptions: effects.map((name) => ({ name, startFrom: "beginning" })),
		},
	]);
	return system === "redis"
		? provisionRedis(declaration, redisUrl, redisAdminUrl)
		: provisionNats(declaration, natsRuntime, natsAdmin, 2 ** 20);
}

async function history(deployment: Deployment, windowMs?: number) {
	const generation = deployment.declaration.generation;
	if (deployment.system === "redis") {
		const admin = createClient({
			url: redisAdminUrl,
			RESP: 2,
			socket: { reconnectStrategy: false },
		});
		await admin.connect();
		try {
			const stream = new RedisAddresses(generation).stream(orders);
			const rows = await admin
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.sendCommand<[Buffer, Buffer[]][]>([
					"XRANGE",
					stream,
					"-",
					"+",
					"COUNT",
					"20",
				]);
			return rows.map(([id, fields]) => ({
				position: String(id),
				storedAtMs: Number(String(id).split("-")[0]),
				body: Buffer.from(fields[1]),
			}));
		} finally {
			await admin.close();
		}
	}
	const nc = await connect(natsAdmin);
	try {
		const manager = await jetstreamManager(nc);
		const name = addressFor(orders, generation).stream.name;
		if (windowMs !== undefined) {
			const info = await manager.streams.update(name, {
				duplicate_window: windowMs * 1e6,
			});
			assert.equal(info.config.duplicate_window, windowMs * 1e6);
		}
		const info = await manager.streams.info(name);
		assert.ok(info.state.messages <= 20);
		const rows = [];
		for (
			let seq = Math.max(1, info.state.first_seq);
			seq <= info.state.last_seq;
			seq++
		) {
			const msg = await manager.streams.getMessage(name, { seq });
			assert.ok(msg);
			rows.push({
				position: String(msg.seq),
				storedAtMs: msg.time.getTime(),
				body: Buffer.from(msg.data),
			});
		}
		return rows;
	} finally {
		await nc.close();
	}
}

async function receive(
	deployment: Deployment,
	host: OrderService,
	effects: readonly OrderEffect[],
	required: readonly CommittedOrderPosition[] = [],
) {
	const gaps = host.uncovered(required);
	if (gaps.length) return { gaps };
	const manifest = new TopologyManifest(deployment.declaration);
	const broker = openBroker(deployment, 1);
	const probe = new FakeProbe();
	const app = new Flume({
		namespace: "fulfillment",
		broker,
		probe,
		codec: new JsonCodec(),
		clock: new SystemClock(),
	});
	for (const effect of effects)
		app.on(manifest.member(orders, { name: effect }), {
			async handle(event) {
				assert.ok(typeof event.payload === "string");
				host.recordAction(effect, event.id, event.payload);
			},
		});
	try {
		await broker.connect();
		await app.start();
		return {
			gaps,
			broker,
			probe,
			async close() {
				try {
					await app.stop();
				} finally {
					await broker.close();
				}
			},
		};
	} catch (error) {
		try {
			await app.stop();
		} finally {
			await broker.close();
		}
		throw error;
	}
}

function actionCounts(host: OrderService) {
	using db = new DatabaseSync(host.outbox.statePath);
	return Object.fromEntries(
		db
			.prepare(
				"SELECT effect, COUNT(*) AS count FROM order_actions GROUP BY effect",
			)
			.all()
			.map((r) => [r.effect, r.count]),
	);
}

async function qualify(system: Deployment["system"]) {
	await using cleanup = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "flume-host-outbox-"));
	cleanup.defer(() => rm(dir, { recursive: true, force: true }));
	const host = new OrderService(dir);
	const old = await provision(system, ["ship"]);
	cleanup.defer(() => old.close());
	const duplicateWindowMs = 250;
	await history(old.deployment, duplicateWindowMs);
	await relay(dir, old.deployment, "order-committed");
	const [order] = host.outbox.page();
	assert.ok(order?.state === "pending" && order.attempts === 0);
	const before = host.outbox.get(order.id);
	assert.ok(before?.body);
	await relay(dir, old.deployment, "reserved");
	const reservation = host.outbox.get(order.id);
	assert.ok(reservation?.attempts === 1 && !reservation.possiblePublication);
	assert.deepEqual(await history(old.deployment), []);
	await delay(Math.max(0, reservation.nextEligibleAt - Date.now()));
	await relay(dir, old.deployment, "admitted");
	const ambiguous = host.outbox.get(order.id);
	assert.ok(
		ambiguous?.attempts === 2 &&
			ambiguous.lastOutcome === "unknown" &&
			ambiguous.possiblePublication,
	);
	const first = await history(old.deployment);
	assert.equal(first.length, 1);
	assert.deepEqual(first[0].body, Buffer.from(before.body));
	const previous = await receive(old.deployment, host, ["ship"]);
	assert.ok(previous.probe && previous.close);
	try {
		await eventually(async () =>
			assert.equal(previous.probe.processedCalls.length, 1),
		);
		await delay(
			Math.max(duplicateWindowMs + 1, ambiguous.nextEligibleAt - Date.now()),
		);
		const competing = await Promise.all([
			relay(dir, old.deployment, "confirm"),
			relay(dir, old.deployment, "confirm"),
		]);
		assert.deepEqual(competing.sort(), [0, 1]);
		await eventually(async () =>
			assert.equal(previous.probe.processedCalls.length, 2),
		);
	} finally {
		await previous.close();
	}
	const confirmed = host.outbox.get(order.id);
	assert.ok(confirmed?.attempts === 3 && confirmed.state === "confirmed");
	const oldRows = await history(old.deployment);
	assert.equal(oldRows.length, 2);
	assert.notEqual(oldRows[0].position, oldRows[1].position);
	const retryGapMs = oldRows[1].storedAtMs - oldRows[0].storedAtMs;
	assert.ok(retryGapMs > duplicateWindowMs);
	assert.ok(oldRows.every((row) => row.body.equals(first[0].body)));
	assert.deepEqual(actionCounts(host), { ship: 1 });
	assert.deepEqual(
		previous.probe.processedCalls.map(({ sub, msg }) => [
			sub.name,
			msg.provenance?.generation,
			msg.provenance?.position,
		]),
		oldRows.map((row) => [
			"ship",
			old.deployment.declaration.generation,
			row.position,
		]),
	);
	const committed: CommittedOrderPosition[] = oldRows.map((row) => ({
		generation: old.deployment.declaration.generation,
		position: row.position,
		effect: "ship",
		eventId: Envelope.parse(row.body).id.key(),
		orderId: "17",
	}));
	// The backup and broker history are taken independently. Restore the same host DB
	// path with its relay stopped; receipt loss must block the new worker.
	const backup = join(dir, "committed.sqlite");
	{
		using db = new DatabaseSync(host.outbox.statePath);
		db.prepare("VACUUM INTO ?").run(backup);
	}
	const replacement = await provision(system, ["ship", "audit"]);
	cleanup.defer(() => replacement.close());
	const staleBackup = join(dir, "expired.sqlite");
	await copyFile(backup, staleBackup);
	{
		using expired = new DatabaseSync(staleBackup);
		assert.equal(
			expired
				.prepare(
					"UPDATE order_effect_receipts SET valid_until=1 WHERE effect='ship'",
				)
				.run().changes,
			1,
		);
	}
	await copyFile(staleBackup, host.outbox.statePath);
	const refused = await receive(
		replacement.deployment,
		new OrderService(dir),
		["ship", "audit"],
		committed,
	);
	assert.deepEqual(refused.gaps, committed);
	assert.ok(!refused.broker);
	await copyFile(backup, host.outbox.statePath);
	const live = await receive(
		replacement.deployment,
		new OrderService(dir),
		["ship", "audit"],
		committed,
	);
	assert.ok(live.broker);
	try {
		for (const row of oldRows) await live.broker.publish(orders, row.body);
		await eventually(async () =>
			assert.equal(live.probe.processedCalls.length, 4),
		);
	} finally {
		await live.close();
	}
	const restored = await history(replacement.deployment);
	assert.deepEqual(
		restored.map((row) => row.body),
		oldRows.map((row) => row.body),
	);
	for (const effect of ["ship", "audit"]) {
		assert.deepEqual(
			live.probe.processedCalls
				.filter((call) => call.sub.name === effect)
				.map(({ msg }) => [
					msg.provenance?.generation,
					msg.provenance?.position,
				]),
			restored.map((row) => [
				replacement.deployment.declaration.generation,
				row.position,
			]),
		);
	}
	assert.deepEqual(actionCounts(host), { ship: 1, audit: 1 });

	const failureDir = join(dir, "exhaustion");
	await mkdir(failureDir);
	const failure = new OrderService(failureDir, {
		maxAttempts: 2,
		retryDelay: { initialMs: 500, maximumMs: 500 },
	});
	const failedOrder = failure.placeOrder("18", new Date(43));
	for (let attempt = 1; attempt <= 2; attempt++) {
		const pending = failure.outbox.get(failedOrder.id);
		assert.ok(pending);
		await delay(Math.max(0, pending.nextEligibleAt - Date.now()));
		const contenders = await Promise.all([
			relay(failureDir, old.deployment, "lost-reply", pending.nextEligibleAt),
			relay(failureDir, old.deployment, "lost-reply", pending.nextEligibleAt),
		]);
		assert.deepEqual(contenders.sort(), [0, 1]);
	}
	const exhausted = new OrderService(failureDir).outbox.get(failedOrder.id);
	assert.ok(
		exhausted?.state === "exhausted" &&
			exhausted.attempts === 2 &&
			exhausted.lastOutcome === "unknown" &&
			exhausted.possiblePublication &&
			exhausted.body,
	);
	assert.equal(await relay(failureDir, old.deployment, "confirm"), 0);
	const retainedBody = Buffer.from(exhausted.body);
	const failedRows = (await history(old.deployment)).filter((row) =>
		row.body.equals(retainedBody),
	);
	assert.equal(failedRows.length, 2);
	console.log(
		JSON.stringify({
			system,
			originalGeneration: committed[0].generation,
			replacementGeneration: replacement.deployment.declaration.generation,
			retryGapMs,
			duplicateWindowMs: system === "nats" ? duplicateWindowMs : null,
			previousPositions: oldRows.map((row) => row.position),
			replacementPositions: restored.map((row) => row.position),
			uncovered: refused.gaps,
			committed: actionCounts(host),
			defaultReservations: confirmed.attempts,
			exhausted: {
				attempts: exhausted.attempts,
				outcome: exhausted.lastOutcome,
				nativeRecords: failedRows.length,
				bytes: exhausted.body.length,
			},
		}),
	);
}
async function main() {
	for (const system of ["redis", "nats"] as const) await qualify(system);
}
void main().catch(reportFailure);
