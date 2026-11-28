import { expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { promisify } from "node:util";
import {
	DeliveredMessage,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { RedisStreamsBroker, RedisTopologyAdmin } from "../src";
import { BrokerHarness, REDIS_URL } from "./support/harness";

function application(broker: RedisStreamsBroker, probe: FakeProbe) {
	return new Flume({
		broker,
		namespace: "ledger",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
}

async function restoreEndpoints() {
	const cleanup = new AsyncDisposableStack();
	try {
		const { stdout } = await promisify(execFile)("docker", [
			"compose",
			"port",
			"restored",
			"6379",
		]);
		const restore = createClient({
			url: `redis://${stdout.trim()}`,
			RESP: 2,
			socket: { reconnectStrategy: false },
		});
		await restore.connect();
		cleanup.defer(() => restore.close());
		const restoredProxy = cleanup.use(
			await FaultProxy.start(`redis://${stdout.trim()}`),
		);
		let destination = new URL(REDIS_URL);
		const router = cleanup.use(
			createServer((client) => {
				const upstream = connect(
					Number(destination.port),
					destination.hostname,
				);
				client.on("error", () => upstream.destroy());
				upstream.on("error", () => client.destroy());
				client.on("close", () => upstream.destroy());
				upstream.on("close", () => client.destroy());
				client.pipe(upstream).pipe(client);
			}),
		);
		router.listen(0, "127.0.0.1");
		await once(router, "listening");
		const address = router.address();
		if (!address || typeof address === "string")
			throw new Error("missing listener");
		return {
			restore,
			restoredProxy,
			url: `redis://127.0.0.1:${address.port}`,
			switchEndpoint() {
				destination = new URL(restoredProxy.url);
			},
			[Symbol.asyncDispose]: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}

const reclaim = { interval: 250, minIdleTime: 30000, throughputThreshold: 1e6 };

async function holdDelivery(fixture: BrokerHarness) {
	const member = fixture.manifest.topics[0].subscriptions[0];
	const held = Promise.withResolvers<DeliveredMessage>(),
		release = Promise.withResolvers<void>();
	const sub = new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
	const running = await fixture.broker.consume(sub, async (message) => {
		held.resolve(message);
		await release.promise;
	});
	const close = async () => {
		release.resolve();
		await running.stop();
	};
	try {
		await fixture.broker.publish(member.topic, Uint8Array.of(1));
		return { message: await held.promise, [Symbol.asyncDispose]: close };
	} catch (error) {
		await close();
		throw error;
	}
}

it("keeps a held handler from settling a reused ID on a restored control socket and redelivers on the registered deployment", async () => {
	await using endpoints = await restoreEndpoints();
	const { restore, restoredProxy } = endpoints;
	const name = crypto.randomUUID();
	await using fixture = await BrokerHarness.start({
		members: [{ name: "apply", namespace: "ledger" }],
		reclaim,
		redis: { url: endpoints.url, name },
		transport: { settlement: { timeoutMs: 700 } },
	});
	const { manifest, registration } = fixture,
		member = manifest.topics[0].subscriptions[0];
	const foreign = new RedisTopologyAdmin(
		restore,
		manifest,
		crypto.randomUUID(),
		reclaim,
	);
	await foreign.provisionRoutes();
	await foreign.enroll(member, await foreign.captureFrontier(member));
	const probe = new FakeProbe(),
		app = application(fixture.broker, probe);
	const release = Promise.withResolvers<void>(),
		entered = Promise.withResolvers<AbortSignal>();
	app.on(member, {
		async handle(_event, context) {
			entered.resolve(context.signal);
			await release.promise;
		},
	});
	const control = await fixture.clientIds(name);
	expect(control).toHaveLength(1);
	const stream = fixture.stream(member.topic),
		group = fixture.addresses.group(member, "");
	let id: string;
	try {
		await app.start();
		await app.emit(member.topic.name, "original");
		const host = await entered.promise;
		id = (await fixture.entries(member.topic))[0].id;
		await restore.xAdd(stream, id, { payload: "different effect" });
		await restore.xReadGroup(group, "foreign", [{ key: stream, id: ">" }]);
		endpoints.switchEndpoint();
		const verifying = restoredProxy.dropRepliesAfter(fixture.addresses.seal);
		await fixture.killClients(control);
		await verifying;
		expect(host.aborted).toBe(true);
		release.resolve();
		await waitFor(
			() => probe.ackFailedCalls.length > 0 || probe.processedCalls.length > 0,
		);
		expect(
			(await restore.xPendingRange(stream, group, id, id, 1)).map(
				(row) => row.consumer,
			),
		).toEqual(["foreign"]);
		expect(probe.ackFailedCalls).toHaveLength(1);
		expect(await fixture.pendingCount(member.topic.name, group, id)).toBe(1);
	} finally {
		release.resolve();
		restoredProxy.resume();
		await app.stop();
		await fixture.broker.close();
	}
	await fixture.makePendingEligible(member.topic.name, group);
	const successor = new RedisStreamsBroker({
		manifest,
		registration,
		redis: { url: REDIS_URL },
		reclaim,
		readTimeout: 100,
	});
	const observed = new FakeProbe(),
		active = application(successor, observed);
	const effects: unknown[] = [];
	active.on(member, {
		async handle(event) {
			effects.push(event.payload);
		},
	});
	try {
		await successor.connect();
		await active.start();
		await waitFor(() => observed.processedCalls.length === 1);
		expect(effects).toEqual(["original"]);
		expect(observed.processedCalls[0].msg).toMatchObject({
			id,
			deliveryCount: 2,
		});
		expect(await fixture.pendingCount(member.topic.name, group, id)).toBe(0);
	} finally {
		await active.stop();
		await successor.close();
	}
});

it.each(["control", "publisher"])(
	"refuses parking and acknowledgement from a delivery after a compatible %s session resumes",
	async (lane) => {
		const name = crypto.randomUUID(),
			laneName = lane === "control" ? name : `publish:${name}`;
		await using fixture = await BrokerHarness.start({
			members: [{ name: "apply" }],
			redis: { url: REDIS_URL, name },
		});
		const member = fixture.manifest.topics[0].subscriptions[0],
			writers = await fixture.clientIds(laneName);
		expect(writers).toHaveLength(1);
		await using held = await holdDelivery(fixture);
		const msg = held.message;

		await expect(
			msg.park(member.topic, Uint8Array.of(4)),
		).rejects.toMatchObject({ outcome: "refused" });
		const before = await fixture.clientIds(laneName);
		await fixture.killClients(writers);
		await waitFor(() => msg.execution?.signal.aborted === true);
		expect(() => msg.execution?.assertCanInvoke()).toThrow();
		await waitFor(
			async () =>
				(await fixture.clientIds(laneName)).some(
					(id) => !before.includes(id),
				) && fixture.broker.lifetime.state.status === "running",
		);

		await expect(
			msg.park(member.parking, Uint8Array.of(2)),
		).rejects.toMatchObject({ outcome: "refused" });
		await expect(msg.ack()).rejects.toMatchObject({
			name: "SettlementUnconfirmedError",
		});
		expect(await fixture.maint.xLen(fixture.stream(member.parking))).toBe(0);
		expect(
			await fixture.pendingCount(
				member.topic.name,
				fixture.addresses.group(member, ""),
				msg.id,
			),
		).toBe(1);
		await fixture.broker.publish(member.parking, Uint8Array.of(3));
		expect(await fixture.maint.xLen(fixture.stream(member.parking))).toBe(1);
	},
);

it("refuses a restored reader with matching routes but a different enrollment before reading or reclaiming", async () => {
	await using endpoints = await restoreEndpoints();
	const name = crypto.randomUUID();
	await using fixture = await BrokerHarness.start({
		members: [{ name: "apply", namespace: "ledger" }],
		reclaim,
		redis: { url: endpoints.url, name },
	});
	const { manifest, registration } = fixture,
		member = manifest.topics[0].subscriptions[0];
	const admin = new RedisTopologyAdmin(
		endpoints.restore,
		manifest,
		registration.authority,
		reclaim,
	);
	await admin.provisionRoutes();
	await admin.enroll(member, await admin.captureFrontier(member));
	const stream = fixture.stream(member.topic),
		group = fixture.addresses.group(member, "");
	await endpoints.restore.set(
		fixture.addresses.specificationKey(group),
		"different/0-0",
	);
	await endpoints.restore.xAdd(stream, "100-1", { payload: "foreign-pending" });
	await endpoints.restore.xReadGroup(group, "foreign", [
		{ key: stream, id: ">" },
	]);
	await endpoints.restore.xAdd(stream, "100-2", { payload: "foreign-unread" });
	const app = application(fixture.broker, new FakeProbe()),
		calls: unknown[] = [];
	const health = app.on(member, {
		async handle(event) {
			calls.push(event.payload);
		},
	});
	const original = await fixture.clientIds(name);
	try {
		await app.start();
		const reader = (await fixture.clientIds(name)).filter(
			(id) => !original.includes(id),
		);
		expect(reader).toHaveLength(1);
		endpoints.switchEndpoint();
		await fixture.killClients(reader);
		expect(await health.terminal).toMatchObject({
			status: "terminal",
			reason: "refused",
		});
		expect(calls).toEqual([]);
		expect(
			await endpoints.restore.xPendingRange(stream, group, "-", "+", 2),
		).toMatchObject([
			{ id: "100-1", consumer: "foreign", deliveriesCounter: 1 },
		]);
		expect(await endpoints.restore.xInfoGroups(stream)).toMatchObject([
			{ lag: 1, pending: 1 },
		]);
		expect(await endpoints.restore.xLen(fixture.stream(member.parking))).toBe(
			0,
		);
	} finally {
		await app.stop();
	}
});

it("keeps a held delivery out of an incompatible publisher while its restored socket is being inspected", async () => {
	await using endpoints = await restoreEndpoints();
	const name = crypto.randomUUID();
	await using fixture = await BrokerHarness.start({
		members: [{ name: "apply" }],
		reclaim,
		redis: { url: endpoints.url, name },
	});
	const member = fixture.manifest.topics[0].subscriptions[0];
	const foreign = new RedisTopologyAdmin(
		endpoints.restore,
		fixture.manifest,
		crypto.randomUUID(),
		reclaim,
	);
	await foreign.provisionRoutes();
	await foreign.enroll(member, await foreign.captureFrontier(member));
	await using held = await holdDelivery(fixture);
	const msg = held.message;
	try {
		endpoints.switchEndpoint();
		const inspecting = endpoints.restoredProxy.dropRepliesAfter(
			fixture.addresses.seal,
		);
		const writers = await fixture.clientIds(`publish:${name}`);
		expect(writers).toHaveLength(1);
		await fixture.killClients(writers);
		await inspecting;
		await expect(
			msg.park(member.parking, Uint8Array.of(7)),
		).rejects.toMatchObject({ outcome: "refused" });
		expect(await endpoints.restore.xLen(fixture.stream(member.parking))).toBe(
			0,
		);
		expect(
			await fixture.pendingCount(
				member.topic.name,
				fixture.addresses.group(member, ""),
				msg.id,
			),
		).toBe(1);
	} finally {
		endpoints.restoredProxy.resume();
	}
});
