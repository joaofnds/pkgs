import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type Consumer,
	ConsumerBindingError,
	type ConsumerEndPolicy,
	ConsumerLifetime,
	type ConsumerObservation,
	DeliveryMode,
	Envelope,
	EventId,
	JsonCodec,
	type PreparedConsumer,
	type Probe,
	RetryPolicy,
	Subscription,
	type SubscriptionHealth,
	Topic,
	Worker,
	WorkerAlreadyStartedError,
	WorkerEndedError,
	WorkerRollbackFailedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { rejectionOf } from "../test-support/rejection-of";
import {
	FakeClock,
	FakeDeliveredMessage,
	FakeProbe,
	FakeRandom,
	FakeServer,
	RecordingHandler,
} from "../testing";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";

const topic = new Topic("jobs");

function subscription(name: string) {
	return new Subscription({
		topic,
		namespace: "billing",
		name,
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 2 }),
		delivery: DeliveryMode.Competing,
	});
}

function bySubscription(
	handles: Record<string, () => PreparedConsumer | Promise<PreparedConsumer>>,
	lifetime?: ConsumerObservation,
): Consumer {
	return { lifetime, prepare: async (sub) => handles[sub.name]() };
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

function caught(operation: Promise<unknown>): Promise<unknown> {
	return operation.then(
		() => undefined,
		(error: unknown) => error,
	);
}

class LateCleanup {
	readonly closing = Promise.withResolvers<void>();
	private readonly cleanup = Promise.withResolvers<void>();

	handle(): PreparedConsumer {
		return handle(async () => {
			this.closing.resolve();
			await this.cleanup.promise;
		});
	}

	finish(): void {
		this.cleanup.resolve();
	}
}

describe(Worker, () => {
	describe("lifetime", () => {
		let runs: Worker[];

		function worker(
			consumer: Consumer,
			policy?: ConsumerEndPolicy,
			probe: Probe = new FakeProbe(),
		) {
			const run = new Worker(
				consumer,
				new JsonCodec(),
				new FakeClock(),
				new FakeRandom(),
				probe,
				policy,
			);
			runs.push(run);
			return run;
		}

		beforeEach(() => {
			runs = [];
		});

		afterEach(async () => {
			await Promise.allSettled(runs.map((run) => run.stop()));
		});

		describe("when stopped while a binding is being prepared", () => {
			let acquired: PromiseWithResolvers<PreparedConsumer>;
			let late: LateCleanup;
			let opened: string[];
			let run: Worker;
			let first: SubscriptionHealth;
			let second: SubscriptionHealth;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const entered = Promise.withResolvers<void>();
				acquired = Promise.withResolvers<PreparedConsumer>();
				late = new LateCleanup();
				opened = [];
				run = worker({
					async prepare(sub) {
						opened.push(sub.name);
						entered.resolve();
						return acquired.promise;
					},
				});
				first = run.register(subscription("first"));
				second = run.register(subscription("second"));
				started = caught(run.start());
				await entered.promise;
			});

			afterEach(() => {
				acquired.resolve(late.handle());
				late.finish();
			});

			it("hands every stop caller the same promise", () => {
				const stop = run.stop();

				const again = run.stop();

				expect(again).toBe(stop);
			});

			it("drains the subscription whose binding is being prepared", () => {
				run.stop();

				expect(first.state.status).toBe("draining");
			});

			it("keeps the subscription draining until the late binding's cleanup finishes", async () => {
				run.stop();

				acquired.resolve(late.handle());
				await nextTurn();

				expect(first.state.status).toBe("draining");
			});

			it("keeps the stop pending until the late binding's cleanup finishes", async () => {
				const stop = run.stop();

				acquired.resolve(late.handle());

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("disposes a binding acquired after shutdown", async () => {
				run.stop();

				acquired.resolve(late.handle());

				expect(await late.closing.promise).toBeUndefined();
			});

			it("refuses a start while stopping", async () => {
				run.stop();

				const restart = run.start();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("aborts the pending start", async () => {
				const stop = run.stop();

				acquired.resolve(handle());
				await stop;

				expect(await started).toEqual(
					anError(DOMException, { name: "AbortError" }),
				);
			});

			it("never prepares a later subscription", async () => {
				const stop = run.stop();

				acquired.resolve(handle());
				await stop;

				expect(opened).toEqual(["first"]);
			});

			it("stops every subscription and ends stopped", async () => {
				const stop = run.stop();

				acquired.resolve(handle());
				await stop;

				expect(first.state.status).toBe("stopped");
				expect(second.state.status).toBe("stopped");
				expect(await run.ended).toEqual({ status: "stopped" });
			});
		});

		describe("when a later prepare is refused", () => {
			const refusal = new Error("binding refused");
			let second: PromiseWithResolvers<PreparedConsumer>;
			let events: string[];
			let run: Worker;
			let refused: SubscriptionHealth;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const preparingSecond = Promise.withResolvers<void>();
				second = Promise.withResolvers<PreparedConsumer>();
				events = [];
				run = worker(
					bySubscription({
						first: () => ({
							...handle(),
							async activate() {
								events.push("pull");
							},
							async stop() {
								events.push("disposed");
							},
						}),
						second: () => {
							preparingSecond.resolve();
							return second.promise;
						},
					}),
				);
				run.register(subscription("first"));
				refused = run.register(subscription("second"));
				started = caught(run.start());
				await preparingSecond.promise;
			});

			afterEach(async () => {
				second.reject(refusal);
				await started;
			});

			it("holds every pull until all bindings are prepared", () => {
				expect(events).toEqual([]);
			});

			it("disposes the prepared binding without pulling from it", async () => {
				second.reject(refusal);

				await started;

				expect(events).toEqual(["disposed"]);
			});

			it("fails the startup with the refusal", async () => {
				second.reject(refusal);

				const failure = await started;

				expect(failure).toBe(refusal);
				expect(refused.state).toMatchObject({
					status: "terminal",
					cause: refusal,
				});
				expect(await run.ended).toMatchObject({
					status: "terminal",
					subscription: "second",
					cause: refusal,
				});
			});
		});

		describe("when a prepared handle stops before commit", () => {
			let early: ReturnType<typeof handle>;
			let later: PromiseWithResolvers<PreparedConsumer>;
			let pulled: string[];
			let run: Worker;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const installing = Promise.withResolvers<void>();
				early = handle();
				later = Promise.withResolvers<PreparedConsumer>();
				pulled = [];
				run = worker(
					bySubscription({
						first: () => ({
							...early,
							async activate() {
								pulled.push("first");
							},
						}),
						second: () => {
							installing.resolve();
							return later.promise;
						},
					}),
				);
				run.register(subscription("first"));
				run.register(subscription("second"));
				started = caught(run.start());
				await installing.promise;
			});

			afterEach(async () => {
				later.resolve(handle());
				await started;
			});

			it("fails the startup naming the stopped subscription", async () => {
				early.lifetime.stop();
				later.resolve(handle());

				const failure = await started;

				expect(failure).toEqual(
					anError(WorkerEndedError, {
						outcome: expect.objectContaining({
							reason: "failed",
							subscription: "first",
						}),
					}),
				);
				expect(await run.ended).toMatchObject({
					status: "terminal",
					reason: "failed",
					subscription: "first",
				});
			});

			it("never pulls from any binding", async () => {
				early.lifetime.stop();
				later.resolve(handle());

				await started;

				expect(pulled).toEqual([]);
			});
		});

		describe("when one consumer's stop throws synchronously", () => {
			const thrown = new Error("sync stop");
			let held: LateCleanup;
			let run: Worker;

			beforeEach(async () => {
				held = new LateCleanup();
				run = worker(
					bySubscription({
						first: () =>
							handle(() => {
								throw thrown;
							}),
						second: () => held.handle(),
					}),
				);
				run.register(subscription("first"));
				run.register(subscription("second"));
				await run.start();
			});

			afterEach(() => {
				held.finish();
			});

			it("waits for every other cleanup before rejecting", async () => {
				const stop = run.stop();

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("rejects with the throw attributed to its subscription", async () => {
				const stop = run.stop();

				held.finish();

				expect(await rejectionOf(stop)).toEqual(
					anError(WorkerStopFailedError, {
						errors: [
							anError(ConsumerStopFailedError, {
								subscription: "first",
								cause: thrown,
							}),
						],
					}),
				);
			});

			it("hands every stop caller the same rejection", async () => {
				const stop = run.stop();

				const other = run.stop();
				held.finish();
				await caught(stop);

				expect(other).toBe(stop);
			});

			it("ends stopped", async () => {
				const stop = run.stop();

				held.finish();
				await caught(stop);

				expect(await run.ended).toMatchObject({ status: "stopped" });
			});
		});

		describe("with two subscriptions on one connection", () => {
			let connection: ConsumerLifetime;
			let a: ReturnType<typeof handle>;
			let b: ReturnType<typeof handle>;
			let policyCalls: string[];
			let first: SubscriptionHealth;
			let sibling: SubscriptionHealth;
			let run: Worker;

			beforeEach(async () => {
				connection = new ConsumerLifetime();
				a = handle();
				b = handle();
				policyCalls = [];
				run = worker(
					bySubscription({ a: () => a, b: () => b }, connection),
					(failure) => {
						policyCalls.push(failure.scope);
					},
				);
				first = run.register(subscription("a"));
				sibling = run.register(subscription("b"));
				await run.start();
			});

			it("ends a refused subscription terminal", async () => {
				a.lifetime.fail("refused");

				expect(await first.terminal).toMatchObject({
					status: "terminal",
					reason: "refused",
				});
			});

			it("keeps a refused subscription's sibling running", async () => {
				a.lifetime.fail("refused");

				await first.terminal;

				expect(sibling.state.status).toBe("running");
			});

			it("reports a stalled sibling", () => {
				b.lifetime.stall();

				expect(sibling.state.status).toBe("stalled");
			});

			it("reports a sibling recovered from a stall as running", () => {
				b.lifetime.stall();

				b.lifetime.resume();

				expect(sibling.state.status).toBe("running");
			});

			describe("when the connection is exhausted after a refusal", () => {
				beforeEach(async () => {
					a.lifetime.fail("refused");
					await first.terminal;
				});

				it("ends the worker naming the subscriptions still on the connection", async () => {
					connection.fail("exhausted", new Error("no sockets"), "connection");

					expect(await run.ended).toMatchObject({
						status: "terminal",
						reason: "exhausted",
						scope: "connection",
						affected: [{ name: "b" }],
					});
				});

				it("ends the running sibling", async () => {
					connection.fail("exhausted", new Error("no sockets"), "connection");

					await run.ended;

					expect(sibling.state).toMatchObject({
						status: "terminal",
						reason: "exhausted",
					});
				});

				it("keeps the refusal as the refused subscription's end", async () => {
					connection.fail("exhausted", new Error("no sockets"), "connection");

					await run.ended;

					expect(first.state).toMatchObject({
						status: "terminal",
						reason: "refused",
					});
				});

				it("asks the end policy about each failure in order", async () => {
					connection.fail("exhausted", new Error("no sockets"), "connection");

					await run.ended;

					expect(policyCalls).toEqual(["subscription", "connection"]);
				});
			});
		});

		it("lists each subscription's state with its cause in its status", async () => {
			const stalledReader = handle();
			const refusedReader = handle();
			const refusal = new Error("group deleted");
			const run = worker(
				bySubscription(
					{
						running: () => handle(),
						stalled: () => stalledReader,
						refused: () => refusedReader,
					},
					new ConsumerLifetime(),
				),
			);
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
		});

		it("cancels a queued activation when another consumer isolates the binding", async () => {
			const second = handle();
			const activity: string[] = [];
			const run = worker(
				bySubscription({
					first: () => ({
						...handle(),
						async activate() {
							second.lifetime.fail("refused");
						},
					}),
					second: () => ({
						...second,
						async activate() {
							activity.push("activated");
						},
						async stop() {
							activity.push("stopped");
						},
					}),
				}),
			);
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
				bySubscription(
					{ first: () => first, second: () => handle() },
					connection,
				),
				() => {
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
			const broker = new FakeServer().connect({
				id: "0000000000000001",
				clock: new FakeClock(),
				random: new FakeRandom(),
			});
			broker.lifetime.fail(
				"refused",
				new Error("credentials refused"),
				"connection",
			);
			const run = worker(broker);

			const start = run.start();

			expect(await rejectionOf(start)).toEqual(
				anError(WorkerEndedError, {
					outcome: expect.objectContaining({
						reason: "refused",
						scope: "connection",
					}),
				}),
			);
			expect(await run.ended).toMatchObject({
				status: "terminal",
				reason: "refused",
				scope: "connection",
			});
		});

		it("keeps binding refusal and cleanup errors separately identifiable", async () => {
			const denied = new Error("subscription inspection refused");
			const cleanup = new Error("close failed");
			const run = worker(
				bySubscription({
					first: () =>
						handle(async () => {
							throw cleanup;
						}),
					second: () => {
						throw new ConsumerBindingError("refused", denied);
					},
				}),
			);
			run.register(subscription("first"));
			const failed = run.register(subscription("second"));

			const start = run.start();

			expect(await rejectionOf(start)).toEqual(
				anError(WorkerRollbackFailedError, {
					failure: anError(ConsumerBindingError, {
						reason: "refused",
						cause: denied,
					}),
					rollback: anError(WorkerStopFailedError, {
						errors: [
							anError(ConsumerStopFailedError, {
								subscription: "first",
								cause: cleanup,
							}),
						],
					}),
				}),
			);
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

		describe("while a later binding is still being prepared", () => {
			const fault = new Error("pull unavailable");
			let second: PromiseWithResolvers<PreparedConsumer>;
			let pulling: string[];
			let first: SubscriptionHealth;
			let failed: SubscriptionHealth;
			let run: Worker;
			let start: Promise<void>;

			beforeEach(async () => {
				const prepared = Promise.withResolvers<void>();
				const reader = handle();
				second = Promise.withResolvers<PreparedConsumer>();
				pulling = [];
				run = worker(
					bySubscription({
						first: () => ({
							...reader,
							async activate() {
								await reader.activate();
								pulling.push("first");
							},
						}),
						second: () => {
							prepared.resolve();
							return second.promise;
						},
					}),
				);
				first = run.register(subscription("first"));
				failed = run.register(subscription("second"));
				start = run.start();
				await prepared.promise;
			});

			afterEach(async () => {
				second.resolve(handle());
				await start;
			});

			function failingPull(): PreparedConsumer {
				return {
					...handle(),
					async activate() {
						throw fault;
					},
				};
			}

			it("asks for no native read", () => {
				expect(pulling).toEqual([]);
			});

			it("refuses a second start", async () => {
				const restart = run.start();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("isolates a later pull failure to its subscription", async () => {
				second.resolve(failingPull());

				await start;

				expect(await failed.terminal).toMatchObject({
					name: "second",
					status: "terminal",
					cause: fault,
				});
				expect(first.state.status).toBe("running");
			});

			it("pulls from the committed binding once every binding is prepared", async () => {
				second.resolve(failingPull());

				await start;

				expect(pulling).toEqual(["first"]);
			});

			it("lists the subscriptions in registration order", async () => {
				second.resolve(failingPull());

				await start;

				expect(run.status().subscriptions).toMatchObject([
					{ name: "first" },
					{ name: "second" },
				]);
			});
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
		});

		describe("when a consumer with an outstanding activation throws on stop", () => {
			const fault = new Error("close failed");
			let release: PromiseWithResolvers<void>;
			let run: Worker;

			beforeEach(async () => {
				const entered = Promise.withResolvers<void>();
				release = Promise.withResolvers<void>();
				run = worker({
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
			});

			afterEach(() => {
				release.resolve();
			});

			it("waits for the activation before the stop settles", async () => {
				const stopping = run.stop();

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects the stop with the consumer's fault", async () => {
				const stopping = run.stop();

				release.resolve();

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [{ subscription: "billing", cause: fault }],
				});
			});
		});

		describe("when the host policy throws", () => {
			const cause = new Error("missing durable");
			let probe: FakeProbe;
			let binding: ReturnType<typeof handle>;
			let sub: SubscriptionHealth;
			let run: Worker;

			beforeEach(async () => {
				probe = new FakeProbe();
				binding = handle();
				run = worker(
					{
						async prepare() {
							return binding;
						},
					},
					() => {
						throw new Error("policy broke");
					},
					probe,
				);
				sub = run.register(subscription("affected"));
				await run.start();
			});

			it("isolates the failed subscription", async () => {
				binding.lifetime.fail("missing-topology", cause);

				expect(await sub.terminal).toMatchObject({
					name: "affected",
					reason: "missing-topology",
					cause,
				});
			});

			it("reports the policy failure", async () => {
				binding.lifetime.fail("missing-topology", cause);

				await sub.terminal;

				expect(probe.policyFailures).toEqual([
					{ name: "Error", message: "policy broke" },
				]);
			});

			it("keeps the worker running until it is stopped", async () => {
				binding.lifetime.fail("missing-topology", cause);
				await sub.terminal;

				await run.stop();

				expect(await run.ended).toMatchObject({ status: "stopped" });
			});
		});

		describe("when a subscription observer stops the worker after an activation failure", () => {
			const fault = new Error("cannot pull");
			let notifications: unknown[];
			let sub: SubscriptionHealth;
			let run: Worker;

			beforeEach(() => {
				notifications = [];
				run = worker(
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
				sub = run.register(subscription("billing"));
				sub.observeTerminal((outcome) => {
					notifications.push(outcome);
					void run.stop();
				});
			});

			it("ends terminal with the activation failure", async () => {
				await run.start();

				expect(await run.ended).toMatchObject({
					status: "terminal",
					cause: fault,
					subscription: "billing",
				});
			});

			it("notifies the observer of the terminal outcome once", async () => {
				await run.start();

				expect(notifications).toEqual([await sub.terminal]);
			});
		});

		describe("when a reentrant subscription observer stops the worker after a local failure", () => {
			let local: ReturnType<typeof handle>;
			let decisions: string[];
			let run: Worker;

			beforeEach(async () => {
				local = handle();
				decisions = [];
				run = worker(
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
			});

			it("ends terminal with the local failure", async () => {
				local.lifetime.fail("refused");

				expect(await run.ended).toMatchObject({
					status: "terminal",
					reason: "refused",
					subscription: "billing",
				});
			});

			it("consults the end policy once", async () => {
				local.lifetime.fail("refused");

				await run.ended;

				expect(decisions).toEqual(["refused"]);
			});
		});

		it("preserves a shared end when a subscription observer immediately stops the worker", async () => {
			const broker = new ConsumerLifetime();
			const first = handle();
			const second = handle();
			const run = worker(
				bySubscription({ a: () => first, b: () => second }, broker),
			);
			const a = run.register(subscription("a"));
			const b = run.register(subscription("b"));
			await run.start();
			a.observeTerminal(() => run.stop());

			ConsumerLifetime.failConnection(
				[first.lifetime, second.lifetime, broker],
				"exhausted",
				"connection ended",
			);

			expect(await b.terminal).toMatchObject({
				status: "terminal",
				scope: "connection",
				name: "b",
				cause: "connection ended",
			});
			expect(await run.ended).toMatchObject({
				status: "terminal",
				reason: "exhausted",
				affected: [{ name: "a" }, { name: "b" }],
			});
		});

		describe("when the provider and consumer unsubscribe callbacks throw", () => {
			const fault = new Error("observer teardown failed");
			let released: string[];
			let run: Worker;

			beforeEach(async () => {
				released = [];
				const observation = {
					...new ConsumerLifetime().observation,
					observeTerminal: () => () => {
						throw fault;
					},
				};
				run = worker({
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
			});

			it("rejects the stop with every unsubscribe fault", async () => {
				const stopping = run.stop();

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [
						{ subscription: "a", cause: fault },
						{ subscription: "b", cause: fault },
						fault,
					],
				});
			});

			it("disposes every native handle", async () => {
				await caught(run.stop());

				expect(released).toEqual(["a", "b"]);
			});

			it("ends stopped", async () => {
				await caught(run.stop());

				expect(await run.ended).toEqual({ status: "stopped" });
			});
		});
	});
});
