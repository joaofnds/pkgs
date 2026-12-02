import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeadLetter,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { natsReplayAddress } from "@joaofnds/flume-nats";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { type Deployment, openBroker } from "../benchmark/bench-topology";
import { OrderService } from "../examples/order-service";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";
import { recordObservation } from "./observations";
import {
	natsFixture,
	type ReplayFixture,
	redisFixture,
	sibling,
	startLab,
	target,
	windowMs,
} from "./parking-replay-lab";
import { openOperator } from "./parking-replay-relay";

function proxied(deployment: Deployment, endpoint: string): Deployment {
	if (deployment.system === "nats")
		return {
			...deployment,
			runtime: { ...deployment.runtime, servers: endpoint },
		};
	const url = new URL(deployment.runtimeUrl),
		proxy = new URL(endpoint);
	url.host = proxy.host;
	return { ...deployment, runtimeUrl: url.href };
}
async function qualify(fixture: ReplayFixture, directory: string) {
	await using cleanup = new AsyncDisposableStack();
	await mkdir(join(directory, "host"), { recursive: true });
	const { relay, deployment } = fixture;
	const runtime = openBroker(deployment, 1);
	cleanup.defer(() => runtime.close());
	await runtime.connect();
	const { operator, store, transport } = await openOperator(
			relay,
			directory,
			cleanup,
		),
		parking = target.parking;
	const body = new Envelope({
		id: new EventId({ producer: "checkout", value: "17" }),
		dispatchedAt: new Date(42),
		payload: new JsonCodec().encode("17"),
	}).toBytes();
	const eventId = Envelope.parse(body).id.key();
	const host = new OrderService(join(directory, "host")),
		probe = new FakeProbe();
	const inserted: boolean[] = [];
	let original = true;
	const app = new Flume({
		namespace: "orders",
		broker: runtime,
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	app.on(target, {
		async handle(event) {
			assert.equal(event.id, eventId);
			assert.equal(event.payload, "17");
			if (original) throw new PermanentFailure("shipment unavailable");
			inserted.push(host.recordAction("ship", event.id, "17"));
		},
	});
	app.on(sibling, {
		async handle(event) {
			assert.equal(event.id, eventId);
			assert.equal(event.payload, "17");
			assert.ok(host.recordAction("audit", event.id, "17"));
		},
	});
	cleanup.defer(() => app.stop());
	await app.start();
	await runtime.publish(target.topic, body);
	await eventually(async () => {
		assert.equal(probe.deadLetteredCalls.length, 1);
		assert.equal(probe.processedCalls.length, 1);
	});
	const [entry] = (await operator.list(parking)).entries;
	assert.ok(entry?.status === "ready");
	const { live, parked } = await fixture.original();
	const actual = DeadLetter.parse(parked.body);
	assert.equal(entry.event.position, parked.position);
	assert.equal(entry.event.eventId, eventId);
	assert.equal(actual.details.source.cause, "permanent-failure");
	assert.equal(actual.details.handlerInvoked, true);
	assert.equal(actual.details.destination, parking.key());
	assert.deepEqual(Buffer.from(actual.body), Buffer.from(body));
	assert.deepEqual(live.body, Buffer.from(body));
	assert.ok(parked.at >= live.at);
	assert.deepEqual(
		probe.deadLetteredCalls.map((c) => [
			c.sub.name,
			c.msg.provenance?.route ?? "live",
			c.msg.id,
		]),
		[["ship", "live", live.position]],
	);
	original = false;
	const request = operator.newRequestId(),
		intent = await operator.accept(parking, entry.event, request);
	await fixture.removeSource(entry.event.position);
	assert.equal(await transport.read(parking, entry.event.position), undefined);
	assert.deepEqual(
		await operator.accept(parking, entry.event, request),
		intent,
	);
	await assert.rejects(
		operator.accept(parking, entry.event, operator.newRequestId()),
		/parking position/,
	);
	const address =
		relay.system === "redis" ? relay.runtimeUrl : relay.runtime.servers;
	const marker =
		relay.system === "redis"
			? intent.id
			: "HPUB " +
				natsReplayAddress(target, relay.declaration.generation).subject +
				" ";
	for (const attempt of [1, 2]) {
		using proxy = await FaultProxy.start(address);
		let dropped = false;
		void proxy.dropRepliesAfter(marker).then(() => {
			dropped = true;
		});
		const child = spawn(
			process.execPath,
			[require.resolve("./parking-replay-relay")],
			{
				stdio: ["pipe", "pipe", "inherit"],
				timeout: 15000,
				killSignal: "SIGKILL",
			},
		);
		const finished = once(child, "close");
		let output = "";
		child.stdout.setEncoding("utf8").on("data", (s) => {
			output += s;
		});
		child.stdin.end(
			JSON.stringify({
				deployment: proxied(relay, proxy.url),
				directory,
				id: intent.id,
			}),
		);
		try {
			await eventually(async () => {
				if (child.exitCode !== null || child.signalCode !== null)
					throw new Error(`relay exited before reply loss: ${output}`);
				assert.ok(dropped);
				assert.equal((await fixture.records()).length, attempt);
			});
			const pending = store.get(intent.id);
			assert.ok(
				pending?.state === "pending" &&
					pending.attempts === attempt &&
					pending.possiblePublication &&
					pending.lastOutcome === "unknown",
			);
			assert.equal(await operator.relay(parking, intent.id), 0);
			if (attempt === 1) {
				assert.ok(child.kill("SIGKILL"));
				assert.deepEqual(await finished, [null, "SIGKILL"]);
			} else {
				proxy.sever();
				assert.deepEqual(await finished, [0, null]);
				assert.equal(output.trim(), "1");
				assert.equal(store.get(intent.id)?.lastOutcome, "unknown");
			}
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
				await finished;
			}
		}
	}
	const [first, second] = await fixture.records();
	const inside = second.at - first.at;
	assert.ok(
		inside >= 0 && inside < windowMs,
		"first two broker placements must fall inside window",
	);
	await eventually(async () =>
		assert.ok((await fixture.now()) > second.at + windowMs),
	);
	assert.equal(await operator.relay(parking, intent.id), 1);
	assert.equal(await operator.relay(parking, intent.id), 0);
	const confirmed = store.get(intent.id);
	assert.ok(
		confirmed?.state === "confirmed" &&
			confirmed.attempts === 3 &&
			confirmed.possiblePublication &&
			confirmed.lastOutcome === "confirmed",
	);
	const rows = await fixture.records();
	assert.equal(rows.length, 3);
	for (const row of rows) {
		assert.deepEqual(row.body, Buffer.from(body));
		assert.equal(row.replayId, intent.id);
	}
	const outside = rows[2].at - second.at;
	assert.ok(outside >= windowMs);
	assert.equal(await fixture.siblingPositions(), 0);
	assert.ok(
		first.at >= parked.at &&
			second.at - live.at < windowMs &&
			rows[2].at - live.at >= windowMs,
		"native replay placements must cross the original live publish window",
	);
	await eventually(async () => assert.equal(probe.processedCalls.length, 4));
	const settled = (name: string) =>
		probe.processedCalls
			.filter((c) => c.sub.name === name)
			.map((c) => [c.msg.provenance?.route ?? "live", c.msg.id]);
	assert.deepEqual(
		settled("ship"),
		rows.map((row) => ["replay", row.position]),
	);
	const siblingPositions = settled("audit");
	assert.deepEqual(siblingPositions, [["live", live.position]]);
	assert.deepEqual(inserted, [true, false, false]);
	assert.equal(await fixture.siblingPositions(), 0);
	recordObservation({
		type: "parking-replay",
		node: process.versions.node,
		adapter: relay.system,
		brokerVersion: fixture.brokerVersion,
		replicas: fixture.replicas,
		requestId: request,
		replayId: intent.id,
		eventId,
		bodyHash: intent.bodyHash,
		episode: intent.episode,
		scopeWriteRefusals: 2,
		target: parking.key(),
		sibling: sibling.parking.key(),
		originalLivePosition: live.position,
		originalLiveAtMs: live.at,
		originalParkingPosition: parked.position,
		originalParkingAtMs: parked.at,
		sourceRemoval: relay.system === "nats" ? "native-ttl" : "native-xdel",
		attempts: confirmed.attempts,
		wireRepliesLost: 2,
		killedRelay: 1,
		positions: rows.map((row) => row.position),
		storedAtMs: rows.map((row) => row.at),
		siblingLivePositions: siblingPositions.length,
		siblingReplayPositions: 0,
		logicalEffects: inserted.filter(Boolean).length,
		comparisonWindowMs: windowMs,
		nativeDuplicateWindowMs: relay.system === "nats" ? windowMs : null,
		withinWindowMs: inside,
		afterWindowMs: outside,
	});
}
async function run() {
	await using cleanup = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "flume-parking-replay-"));
	cleanup.defer(() => rm(dir, { recursive: true, force: true }));
	const lab = await startLab(dir, cleanup);
	for (const fixture of [redisFixture, natsFixture]) {
		await using resources = new AsyncDisposableStack();
		const f = await fixture(lab, resources);
		await qualify(f, join(dir, f.relay.system));
	}
}
if (require.main === module) void run().catch(reportFailure);
