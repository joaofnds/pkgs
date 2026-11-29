import { expect, it } from "bun:test";
import {
	DeliveryMode,
	PublishAdmissionError,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiError, type StreamInfo } from "@nats-io/jetstream";
import { RequestError, TimeoutError } from "@nats-io/nats-core";
import { addressFor } from "../src/nats-address";
import { NatsTopology } from "../src/nats-topology";
import { competingAddress } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";
import { RegisteredFixture } from "./support/registered-topology";

async function reader(
	harness: NatsHarness,
	inspect: (read: () => Promise<StreamInfo>) => Promise<StreamInfo>,
) {
	const sub = new Subscription({
		name: "reader",
		topic: new Topic(uniqueTopic()),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
		execution: { slots: 1 },
		handler: { async handle() {} },
	});
	const fixture = await RegisteredFixture.setup(harness.jsm, {
		subscriptions: [sub],
	});
	class ObservedTopology extends NatsTopology {
		override inspectStream(...args: Parameters<NatsTopology["inspectStream"]>) {
			return inspect(() => super.inspectStream(...args));
		}
	}
	const address = competingAddress(sub);
	const pulls = await harness.observeInbox(
		`$JS.API.CONSUMER.MSG.NEXT.*.${address.durable}`,
	);
	return {
		sub,
		pulls,
		topology: new ObservedTopology(fixture.manifest, fixture, fixture.options),
	};
}

function temporarilyUnavailable() {
	return new JetStreamApiError({
		code: 503,
		err_code: 10008,
		description: "JetStream system temporarily unavailable",
	});
}

it("retries timed-out and capacity-refused authenticated inspection on an idle reconnected socket", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const capacity = Promise.withResolvers<void>();
	let timeouts = 0;
	const { sub, pulls, topology } = await reader(harness, async (read) => {
		try {
			return await read();
		} catch (error) {
			if (error instanceof TimeoutError) timeouts++;
			if (error instanceof PublishAdmissionError && error.reason === "capacity")
				capacity.resolve();
			throw error;
		}
	});
	const proxy = await harness.proxy();
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnectTimeWait: 250, reconnectJitter: 1 },
		undefined,
		{ topology, transport: { settlement: { timeoutMs: 200, maxCount: 1 } } },
	);
	const received: string[] = [];
	const handle = await broker.consume(sub, async (msg) => {
		await msg.ack();
		received.push(msg.id);
	});
	try {
		await waitFor(() => pulls.getReceived() > 0);
		proxy.refuseNew();
		proxy.sever();
		await waitFor(() => harness.probe.disconnectedCount === 1);
		const initial = pulls.getReceived();
		const blocked = proxy.stallOn(
			`$JS.API.STREAM.INFO.${addressFor(sub.parkingTopic()).stream.name}`,
		);
		proxy.acceptNew();
		await blocked;
		const firstRetry = await Promise.race([
			capacity.promise.then(() => "capacity"),
			handle.lifetime.terminal,
		]);
		expect(firstRetry).toBe("capacity");
		expect(timeouts).toBeGreaterThanOrEqual(1);
		expect(handle.lifetime.state.status).toBe("stalled");
		expect(pulls.getReceived()).toBe(initial);
		proxy.resume();
		await waitFor(
			() =>
				pulls.getReceived() > initial &&
				handle.lifetime.state.status === "running",
			{ timeout: 5000 },
		);
		expect(received).toEqual([]);
		await broker.publish(sub.topic, Uint8Array.of(1));
		await waitFor(() => received.length === 1);
	} finally {
		proxy.resume();
		pulls.unsubscribe();
	}
}, 10000);

it.each(["restored", "removed"] as const)(
	"checks the %s route before pulling when the last slot frees after an inconclusive inspection",
	async (route) => {
		await using harness = await NatsHarness.start("shared", {
			idleHeartbeat: 500,
		});
		const retrying = Promise.withResolvers<void>(),
			allow = Promise.withResolvers<void>();
		let inspect: "normal" | "unavailable" | "blocked" = "normal";
		const { sub, pulls, topology } = await reader(harness, async (read) => {
			if (inspect === "unavailable") {
				inspect = "blocked";
				throw temporarilyUnavailable();
			}
			if (inspect === "blocked") {
				retrying.resolve();
				await allow.promise;
			}
			return read();
		});
		const broker = await harness.startBroker({}, undefined, { topology });
		const held = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const received: string[] = [];
		const handle = await broker.consume(sub, async (msg) => {
			held.resolve();
			await release.promise;
			await msg.ack();
			received.push(msg.id);
		});
		try {
			await broker.publish(sub.topic, Uint8Array.of(1));
			await held.promise;
			inspect = "unavailable";
			await waitFor(() => inspect === "blocked", { timeout: 3000 });
			expect(handle.lifetime.state.status).toBe("stalled");
			expect(
				harness.probe.consumerStalledCalls.filter(
					(e) => e.reason === "topology_unavailable",
				),
			).toHaveLength(1);
			const before = pulls.getReceived();
			release.resolve();
			await retrying.promise;
			expect(pulls.getReceived()).toBe(before);
			expect(handle.lifetime.state.status).toBe("stalled");
			if (route === "removed") {
				const address = competingAddress(sub);
				await harness.jsm.consumers.delete(
					address.stream.name,
					address.durable,
				);
				allow.resolve();
				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					reason: "missing-topology",
				});
				expect(pulls.getReceived()).toBe(before);
				return;
			}
			allow.resolve();
			await waitFor(() => pulls.getReceived() > before);
			await broker.publish(sub.topic, Uint8Array.of(2));
			await waitFor(() => received.length === 2);
			expect(handle.lifetime.state.status).toBe("running");
		} finally {
			allow.resolve();
			release.resolve();
			pulls.unsubscribe();
		}
	},
	10000,
);

it("retires a candidate refused by a temporary JetStream quorum and installs a later authenticated candidate", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	let dials = 0,
		failures = 0;
	const { sub, pulls, topology } = await reader(harness, async (read) => {
		if (dials === 2) {
			failures++;
			throw new RequestError("inspection failed", {
				cause: temporarilyUnavailable(),
			});
		}
		return read();
	});
	const proxy = await harness.proxy(() => dials++);
	const broker = await harness.startBroker(
		{ servers: proxy.url, reconnect: false },
		undefined,
		{ topology, managedReplacement: { initialMs: 100 } },
	);
	const received = Promise.withResolvers<void>();
	const handle = await broker.consume(sub, async (msg) => {
		await msg.ack();
		received.resolve();
	});
	try {
		await waitFor(() => pulls.getReceived() > 0);
		proxy.sever();
		await waitFor(
			() =>
				harness.probe.reconnectedCount > 0 ||
				handle.lifetime.state.status === "terminal",
			{ timeout: 5000 },
		);
		expect(handle.lifetime.state.status).not.toBe("terminal");
		expect(failures).toBe(1);
		expect(dials).toBe(3);
		expect(proxy.activeConnections).toBe(1);
		await broker.publish(sub.topic, Uint8Array.of(1));
		await received.promise;
		expect(handle.lifetime.state.status).toBe("running");
	} finally {
		pulls.unsubscribe();
	}
}, 10000);
