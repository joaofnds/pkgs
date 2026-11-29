import { beforeEach, describe, expect, it } from "bun:test";
import {
	ConsumerLifetime,
	DeliveredMessage,
	PublishAdmissionError,
	Topic,
} from "@joaofnds/flume";
import { JetStreamApiError, JsMsg } from "@nats-io/jetstream";
import { JetStreamStatusError } from "@nats-io/jetstream/internal";
import { PermissionViolationError, TimeoutError } from "@nats-io/nats-core";
import { NatsMessageSource } from "./consumer-drain";
import { ConsumerEndedError } from "./consumer-ended-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { addressFor } from "./nats-address";
import { NatsConsumer } from "./nats-consumer";
import { NatsReplacement } from "./nats-replacement";
import { resolveOptions } from "./options";
import { FakeConnectionEvents } from "./test-support/fake-connection-events";
import { FakeMessageSource } from "./test-support/fake-message-source";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const topic = new Topic("orders");
const address = {
	topic,
	...addressFor(topic),
	durable: "workers",
};

describe(NatsConsumer, () => {
	let source: FakeMessageSource;
	let connection: FakeConnectionEvents;
	let probe: RecordingBrokerProbe;

	beforeEach(() => {
		source = new FakeMessageSource();
		connection = new FakeConnectionEvents();
		probe = new RecordingBrokerProbe();
	});

	function bind(
		open: () => Promise<NatsMessageSource> = async () => source,
		deliver: (msg: DeliveredMessage) => Promise<void> = async () => {},
		verification = { async recheck() {}, verified: () => true },
	) {
		return new NatsConsumer(
			{
				address,
				generation: "test",
				open,
				deliver,
				connection,
				connectionClosed: () => false,
				settlementFor: (msg) => ({
					park: async () => {},
					ack: () => msg.ackAck(),
					nack: async () => msg.nak(),
				}),
				...verification,
				release: () => {},
			},
			new GuardedBrokerProbe(probe),
			{ idleHeartbeat: 1000 },
		);
	}

	it("admits a verified delivery only while its receiving inbox remains active", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let verified = false;
		const delivered: string[] = [];
		const handle = bind(
			async () => source,
			async (msg) => {
				delivered.push(msg.id);
			},
			{
				verified: () => verified,
				async recheck() {
					entered.resolve();
					await resume.promise;
					verified = true;
				},
			},
		);
		try {
			await handle.activate();
			source.push({
				seq: 1,
				data: Uint8Array.of(1),
				info: { deliveryCount: 1 },
			} as JsMsg);
			await entered.promise;
			void handle.stop();
			resume.resolve();
			await new Promise<void>((done) => setImmediate(done));

			expect(verified).toBe(true);
			expect(delivered).toEqual([]);
		} finally {
			resume.resolve();
			await handle.stop();
		}
	});

	it("closes a late pull once and shares its completion with every stop caller", async () => {
		const opening = Promise.withResolvers<NatsMessageSource>();
		const handle = bind(() => opening.promise);
		const activated = handle.activate();

		const first = handle.stop();
		expect(handle.stop()).toBe(first);
		expect(handle.lifetime.state.status).toBe("draining");
		opening.resolve(source);

		await expect(activated).rejects.toBeInstanceOf(ConsumerEndedError);
		await first;
		expect(source.stops).toBe(1);
		expect(connection.subscribers).toBe(0);
		expect(await handle.lifetime.terminal).toEqual({ status: "stopped" });
		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("removes its listeners and reports an unexpected source end once", async () => {
		const handle = bind();
		await handle.activate();
		source.stop();

		expect(await handle.lifetime.terminal).toMatchObject({
			status: "terminal",
			scope: "subscription",
			reason: "failed",
			cause: new ConsumerEndedError(),
		});
		await handle.stop();
		expect(connection.subscribers).toBe(0);
		expect(probe.consumerStoppedCalls).toHaveLength(1);
	});

	it("commits connection loss before an observer can stop a sibling", async () => {
		const broker = new ConsumerLifetime();
		const first = bind();
		const second = bind();
		let observed: string[] = [];
		first.lifetime.observeTerminal(() => {
			observed = [broker.state.status, second.lifetime.state.status];
			void second.stop();
		});

		NatsConsumer.connectionLost(
			[first, second],
			broker,
			"exhausted",
			new Error("socket ended"),
		);

		expect(observed).toEqual(["terminal", "terminal"]);
		expect(await second.lifetime.terminal).toMatchObject({
			status: "terminal",
			scope: "connection",
			reason: "exhausted",
		});
		expect(probe.consumerStoppedCalls).toHaveLength(2);
		await Promise.all([first.stop(), second.stop()]);
		expect(connection.subscribers).toBe(0);
	});

	it("commits shared loss on replacement handles before an observer can stop its sibling", async () => {
		const owner = new ConsumerLifetime();
		const recovery = new NatsReplacement(
			{},
			resolveOptions({ nats: {} }),
			probe,
		);
		const a = bind(),
			b = bind();
		const first = recovery.register(a, async () => bind());
		const second = recovery.register(b, async () => bind());
		first.lifetime.observeTerminal(() => {
			void second.stop();
		});

		NatsConsumer.connectionLost(
			[a, b],
			owner,
			"refused",
			new Error("denied"),
			recovery.connectionOwners(),
		);

		expect(await second.lifetime.terminal).toBe(await owner.terminal);
		expect(await first.lifetime.terminal).toBe(await owner.terminal);
		await Promise.all([first.stop(), second.stop()]);
		expect(recovery.connectionOwners()).toEqual([]);
	});

	it("immediately removes an already-ended consumer from replacement membership", async () => {
		const recovery = new NatsReplacement(
			{},
			resolveOptions({ nats: {} }),
			probe,
		);
		const ended = bind();
		await ended.stop();

		const handle = recovery.register(ended, async () => bind());

		expect((await handle.lifetime.terminal).status).toBe("stopped");
		expect(recovery.connectionOwners()).toEqual([]);
	});

	it("reports a failed stop only after the other replacement handle also retires", async () => {
		const recovery = new NatsReplacement(
			{},
			resolveOptions({ nats: {} }),
			probe,
		);
		const failure = new Error("stop failed");
		const failing = bind(async () => ({
			stalled: false,
			status: () => source.status(),
			dispatch: (deliver) => source.dispatch(deliver),
			stop: () => {
				source.stop();
				throw failure;
			},
		}));
		const opening = Promise.withResolvers<NatsMessageSource>();
		const sibling = bind(() => opening.promise);
		const first = recovery.register(failing, async () => bind());
		const second = recovery.register(sibling, async () => bind());
		await first.activate();
		const activated = second.activate().catch((cause) => cause);
		const finished: unknown[] = [];
		const closing = recovery.stop().catch((error) => finished.push(error));
		await new Promise<void>((resolve) => setImmediate(resolve));
		const stillWaiting = finished.length === 0;
		const otherSource = new FakeMessageSource();
		opening.resolve(otherSource);
		await closing;
		expect(stillWaiting).toBe(true);
		expect(finished[0]).toBeInstanceOf(AggregateError);
		expect(await activated).toBeInstanceOf(ConsumerEndedError);
		expect(otherSource.stops).toBe(1);
	});
	it("keeps a disconnected consumer stalled while a buffered message arrives", async () => {
		const received = Promise.withResolvers<void>();
		const handle = bind(
			async () => source,
			async () => received.resolve(),
		);
		await handle.activate();

		connection.disconnect();
		source.push({
			seq: 1,
			data: Uint8Array.of(1),
			info: { deliveryCount: 1 },
		} as JsMsg);
		await received.promise;

		expect(handle.lifetime.state.status).toBe("stalled");
		await handle.stop();
	});

	it.each([
		new JetStreamApiError({
			code: 503,
			err_code: 10008,
			description: "JetStream system temporarily unavailable",
		}),
		new TimeoutError(),
		new PublishAdmissionError("capacity"),
	])(
		"keeps a reconnected reader stalled after retryable %s until authenticated inspection succeeds",
		async (failure) => {
			const received = Promise.withResolvers<void>();
			let available = false,
				verified = false;
			const handle = bind(
				async () => source,
				async () => received.resolve(),
				{
					verified: () => verified,
					async recheck() {
						if (!available) throw failure;
						verified = true;
					},
				},
			);
			try {
				await handle.activate();
				connection.disconnect();
				connection.reconnect();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(handle.lifetime.state.status).toBe("stalled");

				available = true;
				source.push({
					seq: 1,
					data: Uint8Array.of(1),
					info: { deliveryCount: 1 },
				} as JsMsg);
				await received.promise;
				expect(handle.lifetime.state.status).toBe("running");
			} finally {
				await handle.stop();
			}
		},
	);

	it("receives the SDK's bad request error while the only delivery slot is held", async () => {
		const cause = new JetStreamStatusError("bad request", 400);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const handle = bind(
			async () => ({
				stalled: false,
				status: () => source.status(),
				stop: () => source.stop(),
				async dispatch(deliver) {
					void deliver(
						{
							seq: 1,
							data: Uint8Array.of(1),
							info: { deliveryCount: 1 },
						} as JsMsg,
						source.execution,
						() => {},
					);
					throw cause;
				},
			}),
			() => {
				entered.resolve();
				return release.promise;
			},
		);
		try {
			await handle.activate();
			await entered.promise;

			expect(await handle.lifetime.terminal).toEqual({
				status: "terminal",
				scope: "subscription",
				reason: "refused",
				cause,
			});
		} finally {
			release.resolve();
			await handle.stop();
		}
	});

	it("classifies an administrative 400 as a refused activation", async () => {
		const cause = new JetStreamApiError({
			code: 400,
			err_code: 10003,
			description: "bad request",
		});
		const handle = bind(async () => {
			throw cause;
		});
		await expect(handle.activate()).rejects.toBe(cause);
		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			scope: "subscription",
			reason: "refused",
			cause,
		});
		await handle.stop();
	});

	it("classifies a refused activation and releases its listeners", async () => {
		const cause = new PermissionViolationError(
			"permission denied",
			"subscription",
			"_INBOX.test",
		);
		const handle = bind(async () => {
			throw cause;
		});

		await expect(handle.activate()).rejects.toBe(cause);
		await handle.stop();

		expect(await handle.lifetime.terminal).toEqual({
			status: "terminal",
			scope: "subscription",
			reason: "refused",
			cause,
		});
		expect(connection.subscribers).toBe(0);
	});
});
