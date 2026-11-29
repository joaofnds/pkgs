import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
	DeadLetter,
	DeliveryAdmission,
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient, RESP_TYPES } from "redis";
import { RedisAddresses, RedisStreamsBroker, RedisTopologyAdmin } from "../src";
import { RedisParkingOperator } from "../src/operator";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";

import { runtimeUser } from "../test/support/runtime-user";

export async function parkingPressure(url: string, password: string) {
	const admin = createClient({ url, password, RESP: 2 });
	await admin.connect();
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => admin.close());
	const manifest = new TopologyManifest({
		generation: crypto.randomUUID(),
		topics: [
			{
				name: "fulfil",
				subscriptions: [
					{
						name: "ship",
						namespace: "orders",
						parkingRetry: {
							maxAttempts: 1,
							episodeTimeoutMs: 1000,
							attemptTimeoutMs: 500,
						},
					},
				],
			},
		],
	});
	const reclaim = { interval: 250, staggerMs: 0 };
	const topo = new RedisTopologyAdmin(
		admin,
		manifest,
		crypto.randomUUID(),
		reclaim,
	);
	const receipt = await topo.provisionRoutes();
	const member = manifest.topics[0].subscriptions[0],
		addresses = new RedisAddresses(manifest.generation);
	await topo.enroll(member, await topo.captureFrontier(member));
	const user = await runtimeUser(admin, manifest, receipt, reclaim);
	cleanup.defer(user.close);
	using proxy = await FaultProxy.start(url);
	const admission = new DeliveryAdmission(),
		brokerProbe = new RecordingBrokerProbe();
	const broker = new RedisStreamsBroker(
		{
			manifest,
			registration: receipt,
			redis: {
				url: proxy.url,
				username: user.username,
				password: user.password,
			},
			consumerName: "memory-qualification",
			reclaim,
			readCount: 1,
			readTimeout: 50,
			admission,
		},
		brokerProbe,
	);
	await broker.connect();
	cleanup.defer(() => broker.close());
	const probe = new FakeProbe(),
		app = new Flume({
			broker,
			namespace: "orders",
			clock: new SystemClock(),
			codec: new JsonCodec(),
			probe,
		});
	let invocations = 0;
	app.on(member, {
		async handle() {
			invocations++;
			throw new PermanentFailure("refused order");
		},
	});
	await app.start();
	cleanup.defer(() => app.stop());
	const op = new RedisParkingOperator(admin, manifest, receipt, reclaim);
	const stream = addresses.stream(member.topic),
		group = addresses.group(member, "");
	const originalLimit = (await admin.configGet("maxmemory")).maxmemory;
	const beforeAdmission = proxy.stallOn("before-handler");
	await app.emit(member.topic.name, "admission");
	await waitForResult(
		beforeAdmission,
		"original delivered before native admission",
	);
	const [first] = (await admin.xRange(stream, "-", "+")) ?? [];
	assert.equal(
		(await admin.xPendingRange(stream, group, first.id, first.id, 1))[0]
			.deliveriesCounter,
		1,
	);
	await admin.configSet("maxmemory", "1048576");
	try {
		proxy.resume();
		await assert.rejects(
			admin.sendCommand([
				"HSETNX",
				addresses.parkingState(member.parking),
				"revision",
				"unverified",
			]),
			/OOM/,
		);
		await delay(600);
		assert.equal(invocations, 0);
		assert.equal(
			Number(
				(await admin.hGet(addresses.parkingState(member.parking), "s:0")) !==
					null,
			),
			0,
		);
		assert.equal(
			(await admin.xPendingRange(stream, group, first.id, first.id, 1))[0]
				.deliveriesCounter,
			1,
		);
	} finally {
		await admin.configSet("maxmemory", originalLimit);
	}
	const [firstPending] = await admin.xPendingRange(
		stream,
		group,
		first.id,
		first.id,
		1,
	);
	await admin.sendCommand([
		"XCLAIM",
		stream,
		group,
		firstPending.consumer,
		"0",
		first.id,
		"IDLE",
		"40000",
		"JUSTID",
	]);
	await waitFor(() => probe.deadLetteredCalls.length === 1);
	assert.equal(invocations, 1);
	// Stop the actual selection between the handler result and the native
	// decision. Only deletion-class commands are admitted above noeviction.
	const selecting = proxy.stallOn("$4\r\nHDEL\r\n");
	await app.emit(member.topic.name, "decision-at-ceiling");
	await waitForResult(
		selecting,
		"permanent decision after the application returned",
	);
	const [atCeiling] =
		(await admin.xRevRange(stream, "+", "-", { COUNT: 1 })) ?? [];
	await admin.configSet("maxmemory", "1048576");
	try {
		proxy.resume();
		await waitFor(
			async () =>
				(await op.inspect(member, "live", atCeiling.id))?.attempts === 0,
		);
		await waitFor(() => probe.settlementFailedCalls.length >= 1);
		assert.equal(invocations, 2);
		assert.equal(await admin.xLen(addresses.stream(member.parking)), 1);
	} finally {
		await admin.configSet("maxmemory", originalLimit);
	}
	const [heldPending] = await admin.xPendingRange(
		stream,
		group,
		atCeiling.id,
		atCeiling.id,
		1,
	);
	await admin.sendCommand([
		"XCLAIM",
		stream,
		group,
		heldPending.consumer,
		"0",
		atCeiling.id,
		"IDLE",
		"40000",
		"JUSTID",
	]);
	await waitFor(() => probe.deadLetteredCalls.length === 2);
	const binary = admin.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
	const [[, parkFields]] = await binary.sendCommand<[Buffer, Buffer[]][]>([
		"XREVRANGE",
		addresses.stream(member.parking),
		"+",
		"-",
		"COUNT",
		"1",
	]);
	const [[, originalFields]] = await binary.sendCommand<[Buffer, Buffer[]][]>([
		"XRANGE",
		stream,
		atCeiling.id,
		atCeiling.id,
	]);
	const restored = DeadLetter.parse(parkFields[1]);
	assert.deepEqual(Buffer.from(restored.body), originalFields[1]);
	assert.equal(restored.details.source.cause, "permanent-failure");
	assert.equal(restored.details.deliveryCount, 1);
	assert.equal(restored.details.handlerInvoked, true);
	assert.equal(invocations, 2);
	const held = proxy.stallOn("flume-park-source");
	await app.emit(member.topic.name, "park");
	await waitForResult(held, "registered native parking append");
	const [entry] = (await admin.xRevRange(stream, "+", "-", { COUNT: 1 })) ?? [];
	assert.equal(Number(originalLimit), 8 * 1024 * 1024);
	// The fixture owns this dedicated process. Lowering the limit after reservation
	// makes the actual append hit the hard noeviction ceiling without filling RAM.
	await admin.configSet("maxmemory", "1048576");
	try {
		proxy.resume();
		await waitFor(
			async () =>
				(await op.inspect(member, "live", entry.id))?.issue === "capacity",
		);
		assert.equal(await admin.xLen(addresses.stream(member.parking)), 2);
		const [pending] = await admin.xPendingRange(
			stream,
			group,
			entry.id,
			entry.id,
			1,
		);
		assert.equal(pending.deliveriesCounter, 1);
		const refused = await op.inspect(member, "live", entry.id);
		assert.ok(refused?.token);
		await delay(510);
		await assert.rejects(
			op.retryAfterRecovery(member, "live", entry.id, refused.token),
		);
		await admin.configSet("maxmemory", originalLimit);
		await op.retryAfterRecovery(member, "live", entry.id, refused.token);
		await admin.sendCommand([
			"XCLAIM",
			stream,
			group,
			pending.consumer,
			"0",
			entry.id,
			"IDLE",
			"40000",
			"JUSTID",
		]);
		await waitFor(() => probe.deadLetteredCalls.length === 3);
		assert.equal(invocations, 3);
		assert.equal((await admin.xPending(stream, group)).pending, 0);
		assert.equal(await admin.xLen(addresses.stream(member.parking)), 3);
		// Holding every slot parks the read loop ahead of its next intake, so no
		// XREADGROUP issued before the ceiling can take the entry.
		const blockers = Array.from({ length: member.execution.slots }, () =>
			admission.bind(member.parking.key(), {
				slots: member.execution.slots,
				handlerTimeoutMs: 1000,
				settlementTimeoutMs: 1000,
				leaseMs: 30_000,
				frameBytes: 1,
			}),
		);
		for (const blocker of blockers) cleanup.defer(() => blocker.close());
		assert.equal(admission.snapshot().members, 1);
		const occupied = await Promise.all(
			blockers.map((blocker) => blocker.reserve(1)),
		);
		await waitFor(() => admission.snapshot().waiters === 1);
		await app.emit(member.topic.name, "unread-at-ceiling");
		const refusedTurns = () =>
			brokerProbe.reclaimFailures.length +
			brokerProbe.consumerStalledCalls.length;
		const refusedBefore = refusedTurns();
		await admin.configSet("maxmemory", "1048576");
		try {
			for (const batch of occupied) batch.release();
			await waitFor(async () => {
				assert.equal((await admin.xPending(stream, group)).pending, 0);
				return refusedTurns() >= refusedBefore + 2;
			});
			assert.equal(invocations, 3);
		} finally {
			await admin.configSet("maxmemory", originalLimit);
		}
		await waitFor(() => probe.deadLetteredCalls.length === 4);
		assert.equal(invocations, 4);
		return {
			preAdmissionInvocationsAtCeiling: 0,
			permanentInvocationsAcrossDecisionOom: 1,
			issue: refused.issue,
			attemptsAtCeiling: refused.attempts,
			sourcePendingAtCeiling: 1,
			parkedAfterVerifiedRelief: 1,
			freshReadsAtCeiling: 0,
			handlerInvocations: invocations,
		};
	} finally {
		proxy.resume();
		await admin.configSet("maxmemory", originalLimit);
	}
}

/** The fleet fixture calls this only after its other checks, since promotion ends replication. */
export async function parkingIncidentAfterPromotion(
	primaryUrl: string,
	replicaUrl: string,
	password: string,
) {
	await using cleanup = new AsyncDisposableStack();
	const primary = createClient({ url: primaryUrl, password, RESP: 2 }),
		replica = createClient({ url: replicaUrl, password, RESP: 2 });
	for (const node of [primary, replica]) {
		await node.connect();
		cleanup.defer(() => node.close());
	}
	const manifest = new TopologyManifest({
		generation: crypto.randomUUID(),
		topics: [
			{
				name: "fulfil",
				subscriptions: [
					{ name: "ship", parkingRetry: { maxAttempts: 1, maxPending: 1 } },
				],
			},
		],
	});
	const member = manifest.topics[0].subscriptions[0],
		addresses = new RedisAddresses(manifest.generation);
	const topology = new RedisTopologyAdmin(
		primary,
		manifest,
		crypto.randomUUID(),
	);
	const receipt = await topology.provisionRoutes();
	await topology.enroll(member, await topology.captureFrontier(member));
	const source = addresses.stream(member.topic),
		state = addresses.parkingState(member.parking);
	const u = await runtimeUser(primary, manifest, receipt);
	cleanup.defer(u.close);
	await primary.sendCommand([
		"ACL",
		"SETUSER",
		u.username,
		"clearselectors",
		...addresses.parkingSelectors([member]),
		`(+xadd ~${source})`,
	]);
	const broker = new RedisStreamsBroker({
		manifest,
		registration: receipt,
		redis: { url: primaryUrl, username: u.username, password: u.password },
		readTimeout: 25,
	});
	await broker.connect();
	cleanup.defer(() => broker.close());
	const app = new Flume({
		broker,
		namespace: "fleet",
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	app.on(member, {
		async handle() {
			throw new PermanentFailure("cannot fulfil order");
		},
	});
	await app.start();
	cleanup.defer(() => app.stop());
	await app.emit(member.topic.name, "permanent");
	await waitFor(async () => !!(await replica.hGet(state, "incident")));
	const prior = await new RedisParkingOperator(
		primary,
		manifest,
		receipt,
	).incident(member);
	assert.ok(prior?.id && prior.level === "error" && prior.status === "open");
	await app.stop();
	await replica.sendCommand(["REPLICAOF", "NO", "ONE"]);
	assert.match(await replica.info("replication"), /role:master/);
	const current = await new RedisParkingOperator(
		replica,
		manifest,
		receipt,
	).incident(member);
	assert.deepEqual(current, prior);
	return prior.id;
}
