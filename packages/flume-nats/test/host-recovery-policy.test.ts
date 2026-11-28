import { expect, it } from "bun:test";
import {
	ConsumerEndPolicy,
	DeliveryMode,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor, waitForResult } from "@joaofnds/flume-tck";
import { NatsStreamsBroker } from "../src";
import { ConsumerEndedError } from "../src/consumer-ended-error";
import { NatsHarness } from "./support/nats-harness";

function host(broker: NatsStreamsBroker, onConsumerEnded: ConsumerEndPolicy) {
	return new Flume({
		namespace: "service",
		broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
		onConsumerEnded,
	});
}

it("recovers an established raw subscription when a host opts in on the observed native end", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	const sub = new Subscription({
		name: "raw",
		topic: new Topic(uniqueTopic()),
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 2 }),
		handler: { async handle() {} },
	});
	await harness.provision({ subscriptions: [sub] });
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
	});
	const received: number[] = [];
	const raw = await broker.consume(sub, async (message) => {
		await message.ack();
		received.push(message.body[0]);
	});
	const causes: unknown[] = [];
	const app = host(broker, (failure) => {
		causes.push(failure.cause);
		return failure.status === "stalled" &&
			failure.recovery === "replace-connection" &&
			(failure.cause instanceof ConsumerEndedError ||
				(failure.cause instanceof Error &&
					"code" in failure.cause &&
					["EPIPE", "ECONNRESET"].includes(String(failure.cause.code))))
			? "reconnect"
			: "stop";
	});
	await app.start();
	try {
		proxy.sever();
		await Promise.race([
			waitFor(() => harness.probe.reconnectedCount === 1),
			app.ended.then((outcome) => {
				throw new Error("host ended before replacement", { cause: outcome });
			}),
		]);
		await broker.publish(sub.topic, Uint8Array.of(31));
		await waitFor(() => received[0] === 31);
		expect(causes).toHaveLength(1);
		expect(dials).toBe(2);
		expect(proxy.activeConnections).toBe(1);
		await app.stop();

		proxy.sever();
		const ended = await waitForResult(raw.lifetime.terminal, "unobserved end");
		expect(ended).toMatchObject({ scope: "connection", reason: "exhausted" });
		expect(causes).toHaveLength(1);
		expect(dials).toBe(2);
	} finally {
		await app.stop();
	}
});

it("consults both hosts once and honors stop over the configured replacement and a peer's reconnect", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: {} },
	);
	const decisions: unknown[] = [];
	const stops = host(broker, (failure) => {
		decisions.push(failure.cause);
		return "stop";
	});
	const recovers = host(broker, (failure) => {
		decisions.push(failure.cause);
		return "reconnect";
	});
	await stops.start();
	await recovers.start();
	proxy.sever();
	const ends = await waitForResult(
		Promise.all([stops.ended, recovers.ended]),
		"two stopped hosts",
	);
	expect(decisions).toHaveLength(2);
	expect(decisions[0]).toBeInstanceOf(Error);
	expect(decisions[1]).toBe(decisions[0]);
	for (const end of ends) {
		expect(end).toMatchObject({
			status: "terminal",
			scope: "connection",
			reason: "exhausted",
		});
		if (end.status === "terminal") expect(end.cause).toBe(decisions[0]);
	}
	expect(dials).toBe(1);
	expect(proxy.activeConnections).toBe(0);
});

it("skips revoked registrations and discards votes detached before a replacement can start", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
	});
	const disclosed: string[] = [];
	const reattached = () => {
		disclosed.push("sibling");
		return "reconnect" as const;
	};
	const leaveFirst = broker.observeConnectionRecovery(() => {
		disclosed.push("first");
		return "reconnect";
	});
	const leaveSelf = broker.observeConnectionRecovery(() => {
		disclosed.push("departing");
		leaveFirst();
		leaveSelf();
		leaveSibling();
		broker.observeConnectionRecovery(reattached);
		return "reconnect";
	});
	const leaveSibling = broker.observeConnectionRecovery(reattached);
	proxy.sever();
	expect(
		await waitForResult(broker.lifetime.terminal, "detached policies"),
	).toMatchObject({ scope: "connection", reason: "exhausted" });
	expect(disclosed).toEqual(["first", "departing"]);
	expect(dials).toBe(1);
	expect(proxy.activeConnections).toBe(0);
});

it("cancels a queued replacement when the last voting host stops", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
	});
	const voted = Promise.withResolvers<unknown>();
	const app = host(broker, (failure) => {
		voted.resolve(failure.cause);
		return "reconnect";
	});
	await app.start();
	proxy.sever();
	const original = await waitForResult(voted.promise, "replacement vote");
	await app.stop();
	const end = await waitForResult(
		broker.lifetime.terminal,
		"cancelled replacement",
	);
	expect(end).toMatchObject({ scope: "connection", reason: "exhausted" });
	if (end.status === "terminal") expect(end.cause).toBe(original);
	expect(dials).toBe(1);
	expect(proxy.activeConnections).toBe(0);
});

it("keeps configured transient recovery when direct policy observers fail", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ managedReplacement: {} },
	);
	const seen: string[] = [];
	broker.observeConnectionRecovery(() => {
		seen.push("throw");
		throw new Error("broken observer");
	});
	// Exercise untyped host observers at the boundary.
	for (const value of [
		() => "unsupported",
		() => Promise.reject(new Error("async observer")),
	]) {
		broker.observeConnectionRecovery(() => {
			seen.push("invalid");
			return value() as never;
		});
	}
	proxy.sever();
	await waitFor(() => harness.probe.reconnectedCount === 1);
	expect(seen).toEqual(["throw", "invalid", "invalid"]);
	expect(dials).toBe(2);
});

it.each([false, true])(
	"requires an explicit host decision to renew refused connection credentials (opt-in %s)",
	async (renew) => {
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		let dials = 0;
		const proxy = await harness.proxy(() => dials++);
		let valid = true;
		const handshakes: boolean[] = [];
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				maxReconnectAttempts: 3,
				reconnectTimeWait: 250,
				reconnectJitter: 1,
				user: undefined,
				pass: undefined,
				authenticator: () => {
					handshakes.push(valid);
					return { user: "shared", pass: valid ? "test" : "expired" };
				},
			},
			undefined,
			{ managedReplacement: {} },
		);
		const decisions: unknown[] = [];
		const app = host(broker, (failure) => {
			decisions.push(failure.cause);
			if (
				renew &&
				failure.scope === "connection" &&
				failure.status === "stalled" &&
				failure.reason === "refused"
			) {
				valid = true;
				return "reconnect";
			}
			return undefined;
		});
		await app.start();
		try {
			valid = false;
			proxy.sever();
			if (renew) {
				await waitFor(() => harness.probe.reconnectedCount === 1);
				expect(handshakes.at(-1)).toBe(true);
				expect(proxy.activeConnections).toBe(1);
			} else {
				expect(
					await waitForResult(app.ended, "native auth refusal"),
				).toMatchObject({ scope: "connection", reason: "refused" });
				expect(handshakes.at(-1)).toBe(false);
				await waitFor(() => proxy.activeConnections === 0);
			}
			expect(decisions).toHaveLength(1);
			expect(handshakes).toContain(false);
			expect(dials).toBe(handshakes.length);
			expect(dials).toBeLessThanOrEqual(renew ? 5 : 4);
		} finally {
			await app.stop();
		}
	},
);

it("carries the first end into a failed managed handshake without voting twice", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	let valid = true;
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
		user: undefined,
		pass: undefined,
		authenticator: () => ({ user: "shared", pass: valid ? "test" : "expired" }),
	});
	const original: unknown[] = [];
	const app = host(broker, (failure) => {
		original.push(failure.cause);
		return "reconnect";
	});
	await app.start();
	valid = false;
	proxy.sever();
	const end = await waitForResult(app.ended, "refused replacement");
	expect(end).toMatchObject({ scope: "connection", reason: "refused" });
	expect(original).toHaveLength(1);
	if (end.status === "terminal") {
		expect(end.recoveryCause).toBe(original[0]);
		expect(end.cause).not.toBe(original[0]);
	}
	expect(dials).toBe(2);
});

it("keeps independent direct host registrations when they share one callback", async () => {
	await using harness = await NatsHarness.start("shared", {
		generation: uniqueTopic(),
	});
	let dials = 0;
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker({
		servers: proxy.url,
		reconnect: false,
	});
	const ends: unknown[] = [];
	const shared = (cause: unknown) => {
		ends.push(cause);
		return "reconnect" as const;
	};
	const first = broker.observeConnectionRecovery(shared);
	const second = broker.observeConnectionRecovery(shared);
	proxy.sever();
	await waitFor(() => harness.probe.reconnectedCount === 1);
	expect(ends).toHaveLength(2);
	expect(ends[0]).toBe(ends[1]);
	first();
	first();
	proxy.sever();
	await waitFor(() => harness.probe.reconnectedCount === 2);
	expect(ends).toHaveLength(3);
	second();
	proxy.sever();
	expect(
		await waitForResult(broker.lifetime.terminal, "both registrations gone"),
	).toMatchObject({ reason: "exhausted" });
	expect(dials).toBe(3);
});
