import { expect, it } from "bun:test";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
	DeliveryAdmission,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiError, jetstream } from "@nats-io/jetstream";
import { headers } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { ConsumerDrain } from "../src/consumer-drain";
import { addressFor, natsReplayAddress } from "../src/nats-address";
import { startDial } from "../src/nats-dial";
import { NatsSession } from "../src/nats-session";
import { NatsTopology } from "../src/nats-topology";
import { NoopBrokerProbe } from "../src/noop-broker-probe";
import { resolveOptions } from "../src/options";
import { PullReplyInbox } from "../src/pull-reply-inbox";
import { competingAddress } from "../src/test-support/addresses";
import { FakeConnectionEvents } from "../src/test-support/fake-connection-events";
import { NATS_URL, NatsHarness } from "./support/nats-harness";
import { RegisteredFixture } from "./support/registered-topology";
import { ReloadableNats } from "./support/reloadable-nats";

function subscription(slots = 1) {
	return new Subscription({
		topic: new Topic(uniqueTopic()),
		name: "finite",
		delivery: DeliveryMode.Competing,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 5 }),
		execution: { slots },
	});
}

it.each(["restored", "missing-topology", "refused"] as const)(
	"reports a connected reader stalled through election reinspection until its route is %s",
	async (outcome) => {
		await using server =
			outcome === "refused" ? await ReloadableNats.start() : undefined;
		await using harness = await NatsHarness.start(
			"shared",
			{ idleHeartbeat: 500 },
			server?.url,
		);
		const sub = subscription();
		const fixture = await RegisteredFixture.setup(harness.jsm, {
			subscriptions: [sub],
		});
		const waiting = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		let interrupted = false,
			attempts = 0;
		class InterruptedTopology extends NatsTopology {
			override async inspectStream(
				...args: Parameters<NatsTopology["inspectStream"]>
			) {
				if (interrupted) {
					++attempts;
					if (attempts <= 2)
						throw new JetStreamApiError({
							code: 503,
							err_code: 10008,
							description: "JetStream system temporarily unavailable",
						});
					waiting.resolve();
					await resume.promise;
				}
				return super.inspectStream(...args);
			}
		}
		const topology = new InterruptedTopology(
			fixture.manifest,
			fixture,
			fixture.options,
		);
		const broker = await harness.startBroker(
			server ? { user: "runtime", pass: "test" } : {},
			harness.probe,
			{ topology },
		);
		const address = competingAddress(sub);
		const pulls = await harness.observeInbox(
			`$JS.API.CONSUMER.MSG.NEXT.${address.stream.name}.${address.durable}`,
		);
		const replay = natsReplayAddress(
			fixture.manifest.topics[0].subscriptions[0],
			fixture.manifest.generation,
		);
		const replayPulls = await harness.observeInbox(
			`$JS.API.CONSUMER.MSG.NEXT.${replay.stream.name}.${replay.durable}`,
		);
		const acknowledged = Promise.withResolvers<void>();
		const handle = await broker.consume(sub, async (msg) => {
			await msg.ack();
			acknowledged.resolve();
		});
		try {
			const iterator = pulls[Symbol.asyncIterator]();
			const first = (await iterator.next()).value;
			interrupted = true;
			expect(
				first?.respond(undefined, {
					headers: headers(409, "Leadership Change"),
				}),
			).toBe(true);
			await waiting.promise;

			expect(handle.lifetime.state.status).toBe("stalled");
			expect(pulls.getReceived()).toBe(1);
			expect(replayPulls.getReceived()).toBe(0);
			expect(harness.probe.disconnectedCount).toBe(0);
			expect(
				harness.probe.consumerStalledCalls.filter(
					(event) => event.reason === "topology_unavailable",
				),
			).toHaveLength(1);
			if (outcome === "missing-topology")
				await harness.jsm.consumers.delete(
					address.stream.name,
					address.durable,
				);
			if (server)
				await server.deny(
					`$JS.API.CONSUMER.INFO.${address.stream.name}.${address.durable}`,
					"publish",
				);
			resume.resolve();
			if (outcome === "restored") {
				await iterator.next();
				await broker.publish(sub.topic, Uint8Array.of(1));
				await acknowledged.promise;
				expect(handle.lifetime.state.status).toBe("running");
			} else {
				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					scope: "subscription",
					reason: outcome,
				});
				expect(pulls.getReceived()).toBe(1);
				expect(replayPulls.getReceived()).toBe(0);
			}
		} finally {
			resume.resolve();
			pulls.unsubscribe();
			replayPulls.unsubscribe();
		}
	},
	10000,
);

it.each([
	{ description: "Leadership Change", resumes: true },
	{ description: "Consumer Is Push Based", resumes: false },
])(
	"handles native pull conflict '$description' on a connected socket",
	async ({ description, resumes }) => {
		await using harness = await NatsHarness.start("shared", {
			idleHeartbeat: 500,
		});
		const sub = subscription();
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker();
		const address = competingAddress(sub);
		const pulls = await harness.observeInbox(
			`$JS.API.CONSUMER.MSG.NEXT.${address.stream.name}.${address.durable}`,
		);
		const acknowledged = Promise.withResolvers<void>();
		const handle = await broker.prepare(sub, async (msg) => {
			await msg.ack();
			acknowledged.resolve();
		});
		const inspections = await harness.observeInbox(
			`$JS.API.STREAM.INFO.${addressFor(sub.parkingTopic()).stream.name}`,
		);
		try {
			await handle.activate();
			const iterator = pulls[Symbol.asyncIterator]();
			const request = (await iterator.next()).value;
			expect(
				request?.respond(undefined, { headers: headers(409, description) }),
			).toBe(true);
			if (!resumes) {
				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					scope: "subscription",
					reason: "failed",
				});
				expect(inspections.getReceived()).toBe(0);
				return;
			}

			const next = await Promise.race([
				iterator.next(),
				handle.lifetime.terminal,
			]);
			expect(next).toHaveProperty("done", false);
			expect(inspections.getReceived()).toBeGreaterThan(0);
			await broker.publish(sub.topic, Uint8Array.of(1));
			await acknowledged.promise;
			expect(handle.lifetime.state.status).toBe("running");
			expect(harness.probe.disconnectedCount).toBe(0);
		} finally {
			pulls.unsubscribe();
			inspections.unsubscribe();
		}
	},
);

it.each([false, true])(
	"reinspects the authenticated durable after missed heartbeats on a live socket (deleted: %s)",
	async (deleted) => {
		await using harness = await NatsHarness.start("shared", {
			idleHeartbeat: 500,
		});
		const sub = subscription();
		await harness.provision({ subscriptions: [sub] });
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			undefined,
			{ transport: { settlement: { timeoutMs: 200 } } },
		);
		const address = competingAddress(sub);
		const nextSubject = `$JS.API.CONSUMER.MSG.NEXT.${address.stream.name}.${address.durable}`;
		const fresh = Promise.withResolvers<void>();
		const handle = await broker.prepare(sub, async (msg) => {
			await msg.ack();
			fresh.resolve();
		});
		const pulls = await harness.observeInbox(nextSubject);
		const inspections = await harness.observeInbox(
			`$JS.API.STREAM.INFO.${addressFor(sub.parkingTopic()).stream.name}`,
		);
		const held = proxy.stallOn(nextSubject);
		try {
			await handle.activate();
			await held;
			await waitFor(
				() =>
					harness.probe.consumerStalledCalls.some(
						(s) => s.reason === "heartbeats_missed",
					),
				{ timeout: 3500 },
			);
			// Keep the link connected but stalled longer than the 200 ms inspection deadline.
			await delay(350);
			expect(handle.lifetime.state.status).toBe("stalled");
			expect(harness.probe.disconnectedCount).toBe(0);
			expect(pulls.getReceived()).toBe(0);
			if (deleted)
				await harness.jsm.consumers.delete(
					address.stream.name,
					address.durable,
				);
			proxy.resume();
			if (deleted) {
				expect(await handle.lifetime.terminal).toMatchObject({
					scope: "subscription",
					status: "terminal",
					reason: "missing-topology",
				});
				expect(pulls.getReceived()).toBe(1);
			} else {
				await waitFor(() => pulls.getReceived() >= 2, { timeout: 4500 });
				expect(inspections.getReceived()).toBeGreaterThanOrEqual(2);
				await broker.publish(sub.topic, Uint8Array.of(1));
				await fresh.promise;
				expect(handle.lifetime.state.status).toBe("running");
			}
		} finally {
			proxy.resume();
			pulls.unsubscribe();
			inspections.unsubscribe();
		}
	},
	10000,
);

it("sends zero native NEXT requests when stopped between SDK fetch and iteration", async () => {
	await using harness = await NatsHarness.start();
	const sub = subscription();
	await harness.provision({ subscriptions: [sub] });
	const address = competingAddress(sub);
	const nc = await connect({ servers: NATS_URL, user: "shared", pass: "test" });
	const socket = new Socket();
	const resume = Promise.withResolvers<void>();
	const fetched = Promise.withResolvers<void>();
	const owner = new DeliveryAdmission();
	const binding = owner.bind(sub.key(), {
		slots: 1,
		leaseMs: 30000,
		handlerTimeoutMs: 10000,
		settlementTimeoutMs: 5000,
		frameBytes: 65536,
	});
	const replies = new PullReplyInbox(
		nc,
		() => socket,
		() => nc.flush(),
	);
	const info = await harness.jsm.consumers.info(
		address.stream.name,
		address.durable,
	);
	const durable = jetstream(replies.connection).consumers.getConsumerFromInfo(
		info,
	);
	const fetch = durable.fetch.bind(durable);
	durable.fetch = async (opts) => {
		const messages = await fetch(opts);
		fetched.resolve();
		await resume.promise;
		return messages;
	};
	const source = new ConsumerDrain({
		binding,
		slots: 1,
		idleHeartbeat: 500,
		inbox: replies,
		durable,
		connection: new FakeConnectionEvents(),
		verifiedSocket: async () => socket,
		report: () => {},
		atPendingLimit: async () => false,
		reportStall: () => {},
	});
	const writes = nc.subscribe(
		`$JS.API.CONSUMER.MSG.NEXT.${address.stream.name}.${address.durable}`,
	);
	await nc.flush();
	const run = source.dispatch(async () => {
		throw new Error("unexpected native delivery");
	});
	try {
		await fetched.promise;
		expect(owner.snapshot().slots).toBe(1);
		source.stop();
		resume.resolve();
		await run;
		await nc.flush();
		expect(writes.getReceived()).toBe(0);
		expect(owner.snapshot().slots).toBe(0);
		expect((await durable.info()).num_waiting).toBe(0);
	} finally {
		source.stop();
		resume.resolve();
		socket.destroy();
		await nc.close();
	}
});

it("reports a native bad-request status while the finite pull still has a held delivery", async () => {
	await using harness = await NatsHarness.start();
	const sub = subscription(2);
	await harness.provision({ subscriptions: [sub] });
	const broker = await harness.startBroker();
	const nc = await connect({ servers: NATS_URL, user: "shared", pass: "test" });
	const running = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const address = competingAddress(sub);
	const pulls = await harness.observePull(address);
	try {
		const handle = await broker.consume(sub, async () => {
			running.resolve();
			await release.promise;
		});
		const first = (await pulls[Symbol.asyncIterator]().next()).value;
		await broker.publish(sub.topic, Uint8Array.of(1));
		await running.promise;
		if (!first?.reply) throw new Error("expected a native pull inbox");
		// Ask JetStream to return its own 400 status on the outstanding inbox.
		nc.publish(
			`$JS.API.CONSUMER.MSG.NEXT.${address.stream.name}.${address.durable}`,
			'{"batch":"invalid"}',
			{ reply: first.reply },
		);
		await nc.flush();
		expect(await handle.lifetime.terminal).toMatchObject({
			status: "terminal",
			scope: "subscription",
			reason: "refused",
		});
		expect(
			(await harness.jsm.consumers.info(address.stream.name, address.durable))
				.num_ack_pending,
		).toBe(1);
	} finally {
		release.resolve();
		pulls.unsubscribe();
		await nc.close();
	}
});

it("detaches all stopped reinspection waiters while preserving the active native turn", async () => {
	const lifetime = new AbortController();
	const options = resolveOptions({
		nats: { servers: NATS_URL, user: "shared", pass: "test" },
	});
	const dial = startDial(options.nats, lifetime.signal, 1000);
	const session = await NatsSession.open(
		await dial.result,
		options,
		new NoopBrokerProbe(),
		lifetime.signal,
	);
	const held = Promise.withResolvers<void>();
	const active = new AbortController();
	let entered = 0;
	const first = session.reinspect(active.signal, async () => {
		entered++;
		await held.promise;
	});
	const firstResult = first.catch((error) => error);
	try {
		const queued = Array.from({ length: 512 }, () => new AbortController());
		const results = queued.map((owner) =>
			session
				.reinspect(owner.signal, async () => {
					entered++;
				})
				.catch((error) => error),
		);
		await expect(
			session.reinspect(lifetime.signal, async () => {}),
		).rejects.toMatchObject({ reason: "capacity" });
		for (const owner of queued) owner.abort();
		for (const reason of await Promise.all(results))
			expect(reason.name).toBe("AbortError");
		active.abort();
		expect((await firstResult).name).toBe("AbortError");

		// Repeated replacements take and return wait positions without running a
		// callback or waiting for the old native reply.
		for (let turn = 0; turn < 600; turn++) {
			const owner = new AbortController();
			const obsolete = session
				.reinspect(owner.signal, async () => {
					entered++;
				})
				.catch((e) => e);
			owner.abort();
			expect((await obsolete).name).toBe("AbortError");
		}
		const next = session.reinspect(lifetime.signal, async () => {
			entered++;
			return "healthy";
		});
		expect(entered).toBe(1);
		held.resolve();
		expect(await next).toBe("healthy");
		expect(entered).toBe(2);
	} finally {
		held.resolve();
		await session.close();
	}
});

it("issues no queued topology reads for three saturated handles after stop", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const subs = Array.from({ length: 3 }, () => subscription());
	await harness.provision({ subscriptions: subs });
	const proxy = await harness.proxy();
	const broker = await harness.startBroker({ servers: proxy.url });
	const release = Promise.withResolvers<void>();
	const entered = subs.map(() => Promise.withResolvers<void>());
	const handles = [];
	for (const [i, sub] of subs.entries())
		handles.push(
			await broker.consume(sub, async () => {
				entered[i].resolve();
				await release.promise;
			}),
		);
	const parkingNames = subs.map(
		(sub) => addressFor(sub.parkingTopic()).stream.name,
	);
	const parkingReads = await Promise.all(
		parkingNames.map((name) =>
			harness.observeInbox(`$JS.API.STREAM.INFO.${name}`),
		),
	);
	const liveReads = await Promise.all(
		subs.map((sub) =>
			harness.observeInbox(
				`$JS.API.STREAM.INFO.${addressFor(sub.topic).stream.name}`,
			),
		),
	);
	try {
		const blocked = proxy.stallOn(`$JS.API.STREAM.INFO.${parkingNames[0]}`);
		for (const [i, sub] of subs.entries()) {
			await broker.publish(sub.topic, Uint8Array.of(i));
			await entered[i].promise;
		}
		await blocked;
		// Each handle now holds its only execution credit. Keep the first native
		// inspection blocked through one complete watchdog cycle of its siblings.
		await delay(1050);
		await Promise.all(handles.map((handle) => handle.stop()));
		proxy.resume();
		const current = await broker.consume(subs[0], async (msg) => msg.ack());
		await current.stop();
		expect(parkingReads.map((stream) => stream.getReceived())).toEqual([
			2, 0, 0,
		]);
		expect(liveReads.map((stream) => stream.getReceived())).toEqual([1, 0, 0]);
	} finally {
		proxy.resume();
		release.resolve();
		for (const reads of [...parkingReads, ...liveReads]) reads.unsubscribe();
	}
}, 10000);
