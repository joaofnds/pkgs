import { expect, it } from "bun:test";
import {
	DeadLetter,
	type DeliveredMessage,
	DeliveryAdmission,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src";
import { BrokerHarness, REDIS_URL } from "./support/harness";
import { runtimeUser } from "./support/runtime-user";

async function heldReader(releaseAfterRevocationMs?: number) {
	const cleanup = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	try {
		const h = cleanup.use(
			await BrokerHarness.start({
				members: [
					{
						name: "held",
						namespace: "orders",
						maxAttempts: 3,
						execution: { slots: 2 },
					},
					{ name: "sibling", namespace: "orders" },
				],
			}),
		);
		const [member, sibling] = h.manifest.topics[0].subscriptions;
		const stream = h.stream(member.topic),
			group = h.addresses.group(member, "");
		const user = await runtimeUser(h.maint, h.manifest, h.registration);
		cleanup.defer(user.close);
		let password = user.password,
			authentications = 0,
			rotatedAuthentications = 0,
			dials = 0;
		const proxy = cleanup.use(await FaultProxy.start(REDIS_URL, () => dials++));
		const admission = new DeliveryAdmission();
		const consumerName = "original-owner";
		const broker = new RedisStreamsBroker({
			redis: {
				url: proxy.url,
				credentialsProvider: {
					type: "async-credentials-provider",
					async credentials() {
						authentications++;
						if (password !== user.password) rotatedAuthentications++;
						return { username: user.username, password };
					},
				},
			},
			consumerName,
			admission,
			manifest: h.manifest,
			registration: h.registration,
			reclaim: { interval: 250 },
			readCount: 1,
			readTimeout: 100,
			managedReplacement: {
				initialMs: 2,
				maximumMs: 4,
				attemptTimeoutMs: 250,
				episodeTimeoutMs: 1500,
			},
		});
		cleanup.defer(() => broker.close());
		await broker.connect();
		const probe = new FakeProbe();
		const app = new Flume({
			namespace: "orders",
			broker,
			probe,
			codec: new JsonCodec(),
			clock: new SystemClock(),
		});
		cleanup.defer(() => app.stop());
		cleanup.defer(release.resolve);
		await app.emit("orders", "eligible");
		await app.emit("orders", "exhausted");
		const [eligible, exhausted] = await h.entries(member.topic);
		await h.maint.xReadGroup(group, consumerName, [{ key: stream, id: ">" }], {
			COUNT: 2,
		});
		await h.maint.xClaim(stream, group, consumerName, 0, [
			eligible.id,
			exhausted.id,
		]);
		await h.maint.xClaim(stream, group, consumerName, 0, exhausted.id);
		expect(
			(await h.maint.xPendingRange(stream, group, "-", "+", 2)).map(
				(row) => row.deliveriesCounter,
			),
		).toEqual([2, 3]);

		await app.emit("orders", "peer");
		const peer = (await h.entries(member.topic))[2];
		await h.maint.xReadGroup(group, "active-peer", [{ key: stream, id: ">" }], {
			COUNT: 1,
		});

		const entered = Promise.withResolvers<AbortSignal>();
		const calls: Array<[string, number]> = [];
		const replay: Array<[string, number]> = [];
		const health = app.on(member, {
			async handle(event, { signal }) {
				calls.push([String(event.payload), event.deliveryCount]);
				if (event.payload === "eligible") {
					const [entry] = await h.maint.xPendingRange(
						stream,
						group,
						eligible.id,
						eligible.id,
						1,
					);
					replay.push([String(entry.consumer), entry.deliveriesCounter]);
				}
				if (event.payload === "held") {
					entered.resolve(signal);
					await release.promise;
				}
			},
		});
		const siblings: unknown[] = [];
		const siblingHealth = app.on(sibling, {
			async handle(event) {
				siblings.push(event.payload);
			},
		});

		await app.start();
		await app.emit("orders", "held");
		const signal = await waitForResult(entered.promise, "held Redis delivery");
		if (releaseAfterRevocationMs !== undefined) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			signal.addEventListener(
				"abort",
				() => {
					timer = setTimeout(release.resolve, releaseAfterRevocationMs);
				},
				{ once: true },
			);
			cleanup.defer(() => clearTimeout(timer));
		}
		const [, , , held] = await h.entries(member.topic);
		const counters = () => ({ dials, authentications, rotatedAuthentications });
		const before = counters();
		const read = `XREADGROUP\r\n$5\r\nGROUP\r\n$${Buffer.byteLength(group)}\r\n${group}\r\n`;
		await waitForResult(proxy.dropRepliesAfter(read), "blocked XREADGROUP");
		await waitFor(() => signal.aborted, { timeout: 6500 });
		proxy.resume();
		const expectSibling = async (payload: string) => {
			await app.emit("orders", payload);
			await waitFor(() => siblings.includes(payload));
			expect(siblingHealth.state.status).toBe("running");
		};
		await expectSibling("sentinel");
		return {
			h,
			probe,
			health,
			calls,
			replay,
			group,
			stream,
			held,
			peer,
			eligible,
			exhausted,
			member,
			release,
			before,
			counters,
			expectSibling,
			async rotate() {
				password = crypto.randomUUID();
				await h.maint.sendCommand([
					"ACL",
					"SETUSER",
					user.username,
					"resetpass",
					`>${password}`,
				]);
			},
			[Symbol.asyncDispose]: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}

it.concurrent(
	"isolates a read deadline with a stuck host and keeps the sibling receiving",
	async () => {
		await using f = await heldReader();
		await waitFor(
			() => f.health.state.status === "terminal" || f.calls.length > 1,
			{ timeout: 3500 },
		);
		expect(f.calls).toEqual([["held", 1]]);
		expect(f.health.state).toMatchObject({
			status: "terminal",
			scope: "subscription",
			reason: "exhausted",
			cause: { reason: "episode-timeout" },
		});
		expect(f.counters()).toEqual(f.before);
		await f.expectSibling("after-isolation");
		f.release.resolve();
		await waitFor(() =>
			f.probe.ackFailedCalls.some((call) => call.msg.id === f.held.id),
		);
		expect(await f.h.pendingCount("orders", f.group, f.held.id)).toBe(1);
	},
	15000,
);

it.concurrent(
	"refuses a successor when the old host finishes just outside the episode measured from revocation",
	async () => {
		await using f = await heldReader(1550);
		await waitFor(() =>
			f.probe.ackFailedCalls.some((call) => call.msg.id === f.held.id),
		);
		expect(f.health.state).toMatchObject({
			status: "terminal",
			cause: { reason: "episode-timeout" },
		});
		expect(f.counters()).toEqual(f.before);
	},
	15000,
);

it.concurrent(
	"replaces a quiesced reader using fresh credentials and the original group's retry counts",
	async () => {
		await using f = await heldReader();
		expect(f.counters()).toEqual(f.before);
		await f.rotate();
		f.release.resolve();
		await waitFor(() =>
			f.probe.ackFailedCalls.some((call) => call.msg.id === f.held.id),
		);
		await waitFor(
			() =>
				f.probe.deadLetteredCalls.some(
					(call) => call.msg.id === f.exhausted.id,
				) &&
				f.replay.length === 1 &&
				f.calls.some(([payload]) => payload === "sentinel"),
			{ timeout: 3500 },
		);
		expect(f.counters()).toEqual({
			dials: f.before.dials + 1,
			authentications: f.before.authentications + 1,
			rotatedAuthentications: 1,
		});
		expect(f.health.state.status).toBe("running");
		expect(f.calls).toContainEqual(["eligible", 3]);
		expect(f.calls.some(([payload]) => payload === "peer")).toBe(false);
		const [peer] = await f.h.maint.xPendingRange(
			f.stream,
			f.group,
			f.peer.id,
			f.peer.id,
			1,
		);
		expect(String(peer.consumer)).toBe("active-peer");
		expect(peer.deliveriesCounter).toBe(1);
		expect(f.calls).toContainEqual(["held", 2]);
		expect(f.replay).toEqual([["original-owner", 3]]);
		expect(f.calls.some(([payload]) => payload === "exhausted")).toBe(false);
		const [parked] = await f.h.entries(f.member.parking);
		expect(DeadLetter.parse(parked.payload).details).toMatchObject({
			source: { cause: "attempts-exhausted" },
			deliveryCount: 4,
			handlerInvoked: false,
		});
		expect(await f.h.pendingCount("orders", f.group, f.eligible.id)).toBe(0);
		expect(await f.h.pendingCount("orders", f.group, f.exhausted.id)).toBe(0);
		await waitFor(
			async () => (await f.h.pendingCount("orders", f.group, f.held.id)) === 0,
		);
	},
	15000,
);

it.concurrent.each(["throw", "async"] as const)(
	"revokes an active delivery before consulting a direct reader policy that can %s",
	async (failure) => {
		await using proxy = await FaultProxy.start(REDIS_URL);
		await using h = await BrokerHarness.start({
			redis: { url: proxy.url },
			members: [
				{ name: `work-${failure}`, maxAttempts: 2, execution: { slots: 2 } },
			],
			readCount: 1,
		});
		const [member] = h.manifest.topics[0].subscriptions;
		const sub = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		});
		const received = Promise.withResolvers<DeliveredMessage>();
		const release = Promise.withResolvers<void>();
		let active: DeliveredMessage | undefined;
		let observed: unknown;
		let park: Promise<unknown> | undefined;
		const consumer = await h.broker.prepare(
			sub,
			async (message) => {
				active = message;
				received.resolve(message);
				await release.promise;
			},
			undefined,
			() => {
				observed = [
					consumer.lifetime.state.status,
					active?.execution?.signal.aborted,
				];
				park = active?.park(member.parking, Uint8Array.of(42)).then(
					() => "accepted",
					() => "refused",
				);
				if (failure === "throw") throw new Error("invalid host policy");
				return Promise.reject(
					new Error("asynchronous host policy"),
				) as unknown as boolean;
			},
		);
		try {
			await consumer.activate();
			await h.broker.publish(member.topic, Uint8Array.of(1));
			await waitForResult(received.promise, "first active Redis delivery");
			await waitForResult(
				proxy.dropRepliesAfter("XREADGROUP"),
				"withheld Redis read reply",
			);
			await waitForResult(
				consumer.lifetime.terminal,
				"terminal local subscription",
				7000,
			);
			expect(observed).toEqual(["stalled", true]);
			expect(await park).toBe("refused");
			expect(await h.entries(member.parking)).toHaveLength(0);
		} finally {
			proxy.resume();
			release.resolve();
			await consumer.stop();
		}
	},
	15000,
);
