import { describe, expect, it } from "bun:test";
import {
	type Consumer,
	ConsumerBindingError,
	type ConsumerEndPolicy,
	ConsumerLifetime,
	DeliveryMode,
	Envelope,
	EventId,
	JsonCodec,
	type PreparedConsumer,
	RetryPolicy,
	Subscription,
	Topic,
	Worker,
	WorkerAlreadyStartedError,
	WorkerEndedError,
} from "../index";
import {
	FakeBroker,
	FakeClock,
	FakeDeliveredMessage,
	FakeProbe,
	RecordingHandler,
} from "../testing";

const topic = new Topic("jobs");

function subscription(name: string) {
	return new Subscription({
		topic,
		name,
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 2 }),
		delivery: DeliveryMode.Competing,
	});
}

function worker(consumer: Consumer, policy?: ConsumerEndPolicy) {
	return new Worker(
		consumer,
		new JsonCodec(),
		new FakeClock(),
		new FakeProbe(),
		policy,
	);
}

function handle(
	stop: () => Promise<void> = async () => {},
): PreparedConsumer & { lifetime: ConsumerLifetime } {
	const lifetime = new ConsumerLifetime("starting");
	return {
		lifetime,
		async activate() {
			lifetime.resume();
		},
		stop,
	};
}

describe("worker lifetime", () => {
	it("both stop callers join the disposal of a handle acquired after shutdown", async () => {
		const entered = Promise.withResolvers<void>();
		const acquired = Promise.withResolvers<PreparedConsumer>();
		const cleanup = Promise.withResolvers<void>();
		const closing = Promise.withResolvers<void>();
		const opened: string[] = [];
		const run = worker({
			async prepare(sub) {
				opened.push(sub.name);
				entered.resolve();
				return acquired.promise;
			},
		});
		const first = run.register(subscription("first"));
		const second = run.register(subscription("second"));
		const start = run.start();
		await entered.promise;
		const stop = run.stop();
		expect(run.stop()).toBe(stop);
		expect(first.state.status).toBe("draining");
		acquired.resolve(
			handle(() => {
				closing.resolve();
				return cleanup.promise;
			}),
		);
		await closing.promise;
		expect(await settledBeforeNextTurn(stop)).toBe(false);
		expect(first.state.status).toBe("draining");
		await expect(run.start()).rejects.toBeInstanceOf(WorkerAlreadyStartedError);
		cleanup.resolve();
		await stop;
		await expect(start).rejects.toThrow();
		expect(opened).toEqual(["first"]);
		expect(first.state.status).toBe("stopped");
		expect(second.state.status).toBe("stopped");
		expect(await run.ended).toEqual({ status: "stopped" });
	});

	it("rolls back prepared bindings without starting a pull when a later prepare fails", async () => {
		const first = handle();
		const second = Promise.withResolvers<PreparedConsumer>();
		const preparingSecond = Promise.withResolvers<void>();
		const events: string[] = [];
		const refusal = new Error("binding refused");
		const run = worker({
			async prepare(sub) {
				if (sub.name === "first")
					return {
						...first,
						async activate() {
							events.push("pull");
						},
						async stop() {
							events.push("disposed");
						},
					};
				preparingSecond.resolve();
				return second.promise;
			},
		});
		run.register(subscription("first"));
		const refused = run.register(subscription("second"));
		const start = run.start();
		await preparingSecond.promise;
		expect(events).toEqual([]);
		second.reject(refusal);
		await expect(start).rejects.toBe(refusal);
		expect(events).toEqual(["disposed"]);
		expect(refused.state).toMatchObject({ status: "terminal", cause: refusal });
		expect(await run.ended).toMatchObject({
			status: "terminal",
			subscription: "second",
			cause: refusal,
		});
	});

	it("rolls back startup when a prepared handle stops before commit", async () => {
		const early = handle();
		const later = Promise.withResolvers<PreparedConsumer>();
		const installing = Promise.withResolvers<void>();
		const pulled: string[] = [];
		const run = worker({
			async prepare(sub) {
				if (sub.name === "first")
					return {
						...early,
						async activate() {
							pulled.push(sub.name);
						},
					};
				installing.resolve();
				return later.promise;
			},
		});
		run.register(subscription("first"));
		run.register(subscription("second"));
		const start = run.start();
		await installing.promise;

		early.lifetime.stop();
		later.resolve(handle());

		await expect(start).rejects.toBeInstanceOf(WorkerEndedError);
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "failed",
			subscription: "first",
		});
		expect(pulled).toEqual([]);
	});

	it("attributes a synchronous stop throw, waits for the other cleanup and shares the rejection", async () => {
		const held = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const thrown = new Error("sync stop");
		const run = worker({
			async prepare(sub) {
				return handle(
					sub.name === "first"
						? () => {
								throw thrown;
							}
						: () => {
								entered.resolve();
								return held.promise;
							},
				);
			},
		});
		run.register(subscription("first"));
		run.register(subscription("second"));
		await run.start();
		const stop = run.stop();
		const other = run.stop();
		await entered.promise;
		expect(await settledBeforeNextTurn(stop)).toBe(false);
		held.resolve();
		await expect(stop).rejects.toMatchObject({
			errors: [{ subscription: "first", cause: thrown }],
		});
		expect(other).toBe(stop);
		expect(await run.ended).toMatchObject({ status: "stopped" });
	});

	it("keeps a refused subscription's sibling running, then ends the worker on connection exhaustion", async () => {
		const broker = new ConsumerLifetime();
		const a = handle();
		const b = handle();
		const policyCalls: string[] = [];
		const run = worker(
			{
				lifetime: broker,
				async prepare(sub) {
					return sub.name === "a" ? a : b;
				},
			},
			(failure) => {
				policyCalls.push(failure.scope);
			},
		);
		const first = run.register(subscription("a"));
		const sibling = run.register(subscription("b"));
		await run.start();
		a.lifetime.fail("refused");
		expect(await first.terminal).toMatchObject({
			status: "terminal",
			reason: "refused",
		});
		expect(sibling.state.status).toBe("running");
		b.lifetime.stall();
		expect(sibling.state.status).toBe("stalled");
		b.lifetime.resume();
		expect(sibling.state.status).toBe("running");
		broker.fail("exhausted", new Error("no sockets"), "connection");
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "exhausted",
			scope: "connection",
			affected: [{ name: "b" }],
		});
		expect(sibling.state).toMatchObject({
			status: "terminal",
			reason: "exhausted",
		});
		expect(first.state).toMatchObject({
			status: "terminal",
			reason: "refused",
		});
		expect(policyCalls).toEqual(["subscription", "connection"]);
		await run.stop();
	});

	it("lists each subscription's state with its cause in its status", async () => {
		const stalledReader = handle();
		const refusedReader = handle();
		const readers = new Map([
			["stalled", stalledReader],
			["refused", refusedReader],
		]);
		const refusal = new Error("group deleted");
		const run = worker({
			lifetime: new ConsumerLifetime(),
			async prepare(sub) {
				return readers.get(sub.name) ?? handle();
			},
		});
		run.register(subscription("running"));
		run.register(subscription("stalled"));
		const refused = run.register(subscription("refused"));
		await run.start();

		stalledReader.lifetime.stall();
		refusedReader.lifetime.fail("refused", refusal);
		await refused.terminal;

		expect(run.status()).toMatchObject({
			broker: { status: "running" },
			subscriptions: [
				{ name: "running", state: { status: "running" } },
				{ name: "stalled", state: { status: "stalled" } },
				{
					name: "refused",
					state: {
						status: "terminal",
						scope: "subscription",
						reason: "refused",
						cause: refusal,
					},
				},
			],
		});
	});

	it("reports the broker's end in its status", async () => {
		const broker = new ConsumerLifetime();
		const lost = new Error("no sockets");
		const run = worker({
			lifetime: broker,
			async prepare() {
				return handle();
			},
		});
		run.register(subscription("running"));
		await run.start();

		broker.fail("exhausted", lost, "connection");
		await run.ended;

		expect(run.status().broker).toEqual({
			status: "terminal",
			scope: "connection",
			reason: "exhausted",
			cause: lost,
		});
	});

	it("applies a host stop decision to a local end", async () => {
		const local = handle();
		const run = worker(
			{
				async prepare() {
					return local;
				},
			},
			() => "stop",
		);
		run.register(subscription("affected"));
		await run.start();
		local.lifetime.fail("missing-topology");
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "missing-topology",
			subscription: "affected",
		});
		await run.stop();
	});

	it("cancels a queued activation when another consumer isolates the binding", async () => {
		const second = handle();
		const activity: string[] = [];
		const run = worker({
			async prepare(sub) {
				if (sub.name === "first")
					return {
						...handle(),
						async activate() {
							second.lifetime.fail("refused");
						},
					};
				return {
					...second,
					async activate() {
						activity.push("activated");
					},
					async stop() {
						activity.push("stopped");
					},
				};
			},
		});
		run.register(subscription("first"));
		const isolated = run.register(subscription("second"));

		await run.start();
		await isolated.terminal;
		await run.stop();

		expect(activity).toEqual(["stopped"]);
	});

	it("preserves a shared failure reported during the host decision for a local failure", async () => {
		const connection = new ConsumerLifetime();
		const first = handle();
		const run = worker(
			{
				lifetime: connection,
				async prepare(sub) {
					return sub.name === "first" ? first : handle();
				},
			},
			(failure) => {
				if (failure.scope === "subscription")
					connection.fail("exhausted", new Error("disconnected"), "connection");
				return "stop";
			},
		);
		run.register(subscription("first"));
		const second = run.register(subscription("second"));
		await run.start();

		first.lifetime.fail("refused");

		expect(await run.ended).toMatchObject({
			reason: "exhausted",
			scope: "connection",
			affected: [{ name: "second" }],
		});
		expect(await second.terminal).toMatchObject({ reason: "exhausted" });
	});

	it("notices an already-ended connection even with no subscriptions", async () => {
		const broker = new FakeBroker();
		broker.lifetime.fail(
			"refused",
			new Error("credentials refused"),
			"connection",
		);
		const run = worker(broker);
		await expect(run.start()).rejects.toBeInstanceOf(WorkerEndedError);
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "refused",
			scope: "connection",
		});
	});
	it("keeps binding refusal and cleanup errors separately identifiable", async () => {
		const denied = new Error("subscription inspection refused");
		const cleanup = new Error("close failed");
		const run = worker({
			async prepare(sub) {
				if (sub.name === "second")
					throw new ConsumerBindingError("refused", denied);
				return handle(async () => {
					throw cleanup;
				});
			},
		});
		run.register(subscription("first"));
		const failed = run.register(subscription("second"));
		await expect(run.start()).rejects.toBeInstanceOf(AggregateError);
		expect(await failed.terminal).toMatchObject({
			name: "second",
			reason: "refused",
			cause: denied,
		});
		expect(await run.ended).toMatchObject({
			reason: "refused",
			cleanupErrors: [{ subscription: "first", cause: cleanup }],
		});
	});

	it("commits every binding before asking for a native read and isolates a subsequent pull failure", async () => {
		const prepared = Promise.withResolvers<void>();
		const second = Promise.withResolvers<PreparedConsumer>();
		const fault = new Error("pull unavailable");
		const started: string[] = [];
		const run = worker({
			async prepare(sub) {
				if (sub.name === "first") {
					const reader = handle();
					return {
						...reader,
						async activate() {
							await reader.activate();
							started.push("first");
						},
					};
				}
				prepared.resolve();
				return second.promise;
			},
		});
		const first = run.register(subscription("first"));
		const failed = run.register(subscription("second"));
		const start = run.start();
		await prepared.promise;
		await expect(run.start()).rejects.toBeInstanceOf(WorkerAlreadyStartedError);
		expect(started).toEqual([]);
		second.resolve({
			...handle(),
			async activate() {
				throw fault;
			},
		});
		await start;
		expect(await failed.terminal).toMatchObject({
			name: "second",
			status: "terminal",
			cause: fault,
		});
		expect(started).toEqual(["first"]);
		expect(run.status().subscriptions.map((s) => s.name)).toEqual([
			"first",
			"second",
		]);
		expect(first.state.status).toBe("running");
		await run.stop();
	});

	it("acknowledges a message delivered before activation returns", async () => {
		const delivered = Promise.withResolvers<void>();
		const frame = new Envelope({
			id: new EventId({ producer: "fixture", value: "job" }),
			dispatchedAt: new Date(0),
			payload: new JsonCodec().encode("invoice"),
		});
		const message = new FakeDeliveredMessage(topic, "1", frame.toBytes(), 1);
		const run = worker({
			async prepare(_sub, deliver) {
				const reader = handle();
				return {
					...reader,
					async activate() {
						await deliver(message);
						await reader.activate();
						delivered.resolve();
					},
				};
			},
		});
		run.register(subscription("billing"));

		await run.start();
		await delivered.promise;

		expect(message.acked).toBe(true);
		await run.stop();
	});

	it("joins an outstanding activation even when the same consumer throws on stop", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fault = new Error("close failed");
		const run = worker({
			async prepare() {
				return {
					...handle(() => {
						throw fault;
					}),
					async activate() {
						entered.resolve();
						await release.promise;
					},
				};
			},
		});
		run.register(subscription("billing"));
		await run.start();
		await entered.promise;

		const stopping = run.stop();
		expect(await settledBeforeNextTurn(stopping)).toBe(false);
		release.resolve();
		await expect(stopping).rejects.toMatchObject({
			errors: [{ subscription: "billing", cause: fault }],
		});
	});

	it("reports a host policy throw and applies default isolation", async () => {
		const failure = new Error("policy broke");
		const cause = new Error("missing durable");
		const probe = new (class extends FakeProbe {
			readonly messages: string[] = [];
			policyFailed(error: { message: string }) {
				this.messages.push(error.message);
			}
		})();
		const binding = handle();
		const run = new Worker(
			{
				async prepare() {
					return binding;
				},
			},
			new JsonCodec(),
			new FakeClock(),
			probe,
			() => {
				throw failure;
			},
		);
		const sub = run.register(subscription("affected"));
		await run.start();
		binding.lifetime.fail("missing-topology", cause);
		expect(await sub.terminal).toMatchObject({
			name: "affected",
			reason: "missing-topology",
			cause,
		});
		expect(probe.messages).toEqual(["policy broke"]);
		await run.stop();
		expect(await run.ended).toMatchObject({ status: "stopped" });
	});
	it("attributes an activation failure before a subscription observer requests shutdown", async () => {
		const fault = new Error("cannot pull");
		const run = worker(
			{
				async prepare() {
					return {
						...handle(),
						async activate() {
							throw fault;
						},
					};
				},
			},
			() => "stop",
		);
		const sub = run.register(subscription("billing"));
		const notifications: unknown[] = [];
		sub.observeTerminal((outcome) => {
			notifications.push(outcome);
			void run.stop();
		});

		await run.start();

		expect(await run.ended).toMatchObject({
			status: "terminal",
			cause: fault,
			subscription: "billing",
		});
		expect(notifications).toEqual([await sub.terminal]);
	});

	it("records the local stop decision before notifying a reentrant subscription observer", async () => {
		const local = handle();
		const decisions: string[] = [];
		const run = worker(
			{
				async prepare() {
					return local;
				},
			},
			(failure) => {
				decisions.push(failure.reason);
				return "stop";
			},
		);
		const sub = run.register(subscription("billing"));
		sub.observeTerminal(() => run.stop());
		await run.start();
		local.lifetime.fail("refused");
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "refused",
			subscription: "billing",
		});
		expect(decisions).toEqual(["refused"]);
	});
	it("preserves a shared end when a subscription observer immediately stops the worker", async () => {
		const broker = new ConsumerLifetime();
		const first = handle();
		const second = handle();
		const run = worker({
			lifetime: broker,
			async prepare(sub) {
				return sub.name === "a" ? first : second;
			},
		});
		const a = run.register(subscription("a"));
		const b = run.register(subscription("b"));
		await run.start();
		a.observeTerminal(() => run.stop());
		ConsumerLifetime.failConnection(
			[first.lifetime, second.lifetime, broker],
			"exhausted",
			"replacement handshake ended",
			"original connection ended",
		);
		expect(await b.terminal).toMatchObject({
			status: "terminal",
			scope: "connection",
			name: "b",
			cause: "replacement handshake ended",
			recoveryCause: "original connection ended",
		});
		expect(await run.ended).toMatchObject({
			status: "terminal",
			reason: "exhausted",
			affected: [{ name: "a" }, { name: "b" }],
		});
	});

	it("contains a rejected JavaScript policy while leaving a healthy sibling running", async () => {
		const failure = new Error("unexpected async policy");
		const first = handle();
		const second = handle();
		const probe = new (class extends FakeProbe {
			readonly diagnostics: string[] = [];
			policyFailed(error: { message: string }) {
				this.diagnostics.push(error.message);
			}
		})();
		const run = new Worker(
			{
				async prepare(sub) {
					return sub.name === "a" ? first : second;
				},
			},
			new JsonCodec(),
			new FakeClock(),
			probe,
			// @ts-expect-error JavaScript hosts can return a promise despite the synchronous policy contract.
			async () => {
				throw failure;
			},
		);
		run.register(subscription("a"));
		const sibling = run.register(subscription("b"));
		await run.start();
		first.lifetime.fail("refused");
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(probe.diagnostics).toHaveLength(1);
		expect(sibling.state.status).toBe("running");
		await run.stop();
	});

	it("disposes every native handle even if the provider and consumer unsubscribe callbacks throw", async () => {
		const released: string[] = [];
		const fault = new Error("observer teardown failed");
		const observation = {
			...new ConsumerLifetime().observation,
			observeTerminal: () => () => {
				throw fault;
			},
		};
		const run = worker({
			lifetime: observation,
			async prepare(sub) {
				return {
					...handle(async () => {
						released.push(sub.name);
					}),
					lifetime: observation,
				};
			},
		});
		run.register(subscription("a"));
		run.register(subscription("b"));
		await run.start();
		await expect(run.stop()).rejects.toMatchObject({
			errors: [
				{ subscription: "a", cause: fault },
				{ subscription: "b", cause: fault },
				fault,
			],
		});
		expect(released).toEqual(["a", "b"]);
		expect(await run.ended).toEqual({ status: "stopped" });
	});
});

async function settledBeforeNextTurn(
	operation: Promise<void>,
): Promise<boolean> {
	return Promise.race([
		operation.then(
			() => true,
			() => true,
		),
		new Promise<boolean>((resolve) => setImmediate(resolve, false)),
	]);
}
