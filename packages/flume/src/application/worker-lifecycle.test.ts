import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicSettings } from "../domain/topology-entry";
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
	type Probe,
	RetryPolicy,
	Subscription,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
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
	RecordingHandler,
} from "../testing";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { SubscriptionTerms } from "./governing-terms";
import { ServerClock } from "./server-clock";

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

const RETENTIONS: ReadonlyMap<string, TopicSettings> = new Map([
	[
		topic.key(),
		{
			strategy: "untilAcknowledged",
			maxAgeMs: 60_000,
			deduplicationWindowMs: 60_000,
		},
	],
]);

function termsOf(...names: string[]): ReadonlyMap<string, SubscriptionTerms> {
	return new Map(
		names.map((name) => {
			const sub = subscription(name);
			return [
				sub.key(),
				{ leaseMs: sub.leaseMs, maxAttempts: sub.retry.maxAttempts },
			];
		}),
	);
}

function bySubscription(
	handles: Record<string, () => PreparedConsumer | Promise<PreparedConsumer>>,
): Consumer {
	return { prepare: async (sub) => handles[sub.name]() };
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
			const clock = new FakeClock();
			const run = new Worker(
				consumer,
				new JsonCodec(),
				clock,
				new ServerClock({ serverTime: async () => 0 }, clock),
				new FakeRandom(),
				probe,
				() => {},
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

			it("stops every subscription", async () => {
				const stop = run.stop();

				acquired.resolve(handle());
				await stop;

				expect(first.state.status).toBe("stopped");
				expect(second.state.status).toBe("stopped");
			});

			it("ends stopped", async () => {
				const stop = run.stop();

				acquired.resolve(handle());
				await stop;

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
			});

			it("ends the refused subscription with the refusal", async () => {
				second.reject(refusal);

				await started;

				expect(refused.state).toMatchObject({
					status: "terminal",
					cause: refusal,
				});
			});

			it("ends the worker naming the refused subscription", async () => {
				second.reject(refusal);

				await started;

				expect(await run.ended).toMatchObject({
					status: "terminal",
					subscription: "second",
					cause: refusal,
				});
			});
		});

		describe("when an admitted subscription's prepare is refused", () => {
			const refusal = new ConsumerBindingError("refused", new Error("denied"));
			let probe: FakeProbe;
			let sibling: SubscriptionHealth;
			let refused: SubscriptionHealth;
			let admission: unknown;

			beforeEach(async () => {
				probe = new FakeProbe();
				const waiting = subscription("waiting");
				const run = worker(
					bySubscription({
						sibling: () => handle(),
						waiting: () => {
							throw refusal;
						},
					}),
					undefined,
					probe,
				);
				sibling = run.register(subscription("sibling"));
				refused = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf("sibling"),
					retentions: RETENTIONS,
				});

				admission = await caught(
					run.admit(waiting, termsOf("waiting"), RETENTIONS),
				);
			});

			it("settles the admission", () => {
				expect(admission).toBeUndefined();
			});

			it("ends the subscription with the refusal", () => {
				expect(refused.state).toMatchObject({
					status: "terminal",
					reason: "refused",
					cause: refusal.cause,
				});
			});

			it("reports the subscription's end", () => {
				expect(probe.consumerEndings).toMatchObject([
					{ topic: "jobs", subscription: "waiting", reason: "refused" },
				]);
			});

			it("keeps its sibling running", () => {
				expect(sibling.state).toEqual({ status: "running" });
			});
		});

		describe("when a waiting subscription is lost", () => {
			let probe: FakeProbe;
			let sibling: SubscriptionHealth;
			let lost: SubscriptionHealth;

			beforeEach(async () => {
				probe = new FakeProbe();
				const waiting = subscription("waiting");
				const run = worker(
					bySubscription({ sibling: () => handle() }),
					undefined,
					probe,
				);
				sibling = run.register(subscription("sibling"));
				lost = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf("sibling"),
					retentions: RETENTIONS,
				});

				run.end({ subscription: waiting, reason: "lost", lost: ["messages"] });
			});

			it("ends the subscription as lost", () => {
				expect(lost.state).toEqual({
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				});
			});

			it("reports the subscription's end", () => {
				expect(probe.consumerEndings).toMatchObject([
					{ topic: "jobs", subscription: "waiting", reason: "lost" },
				]);
			});

			it("keeps its sibling running", () => {
				expect(sibling.state).toEqual({ status: "running" });
			});
		});

		describe("when a waiting subscription is lost during stop", () => {
			it("leaves it stopped without reporting an end", async () => {
				const probe = new FakeProbe();
				const waiting = subscription("waiting");
				const run = worker(bySubscription({}), undefined, probe);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf("sibling"),
					retentions: RETENTIONS,
				});
				const stopped = run.stop();

				run.end({ subscription: waiting, reason: "lost", lost: ["messages"] });
				await stopped;

				expect([health.state, probe.consumerEndings]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});

		describe("when a waiting subscription is refused during stop", () => {
			it("leaves it stopped without reporting an end", async () => {
				const probe = new FakeProbe();
				const waiting = subscription("waiting");
				const run = worker(bySubscription({}), undefined, probe);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf("sibling"),
					retentions: RETENTIONS,
				});
				const stopped = run.stop();

				run.refuse(
					waiting,
					new InvalidDeclarationError({ field: "from", requirement: "new" }),
				);
				await stopped;

				expect([health.state, probe.consumerEndings]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});

		describe("when stopped while an admitted subscription is being prepared", () => {
			it("stops the subscription without reporting a failure", async () => {
				const probe = new FakeProbe();
				const entered = Promise.withResolvers<void>();
				const preparing = Promise.withResolvers<PreparedConsumer>();
				const waiting = subscription("waiting");
				const run = worker(
					bySubscription({
						waiting: () => {
							entered.resolve();
							return preparing.promise;
						},
					}),
					undefined,
					probe,
				);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf("sibling"),
					retentions: RETENTIONS,
				});
				const admission = run.admit(waiting, termsOf("waiting"), RETENTIONS);
				await entered.promise;

				const stopped = run.stop();
				preparing.reject(new Error("aborted"));
				await Promise.all([admission, stopped]);

				expect([health.state, probe.consumerEndings]).toEqual([
					{ status: "stopped" },
					[],
				]);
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
			});

			it("ends the worker naming the stopped subscription", async () => {
				early.lifetime.stop();
				later.resolve(handle());

				await started;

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

		describe("with two subscriptions", () => {
			let a: ReturnType<typeof handle>;
			let b: ReturnType<typeof handle>;
			let first: SubscriptionHealth;
			let sibling: SubscriptionHealth;
			let run: Worker;

			beforeEach(async () => {
				a = handle();
				b = handle();
				run = worker(bySubscription({ a: () => a, b: () => b }));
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
		});

		it("lists each subscription's state with its cause in its status", async () => {
			const stalledReader = handle();
			const refusedReader = handle();
			const refusal = new Error("group deleted");
			const run = worker(
				bySubscription({
					running: () => handle(),
					stalled: () => stalledReader,
					refused: () => refusedReader,
				}),
			);
			run.register(subscription("running"));
			run.register(subscription("stalled"));
			const refused = run.register(subscription("refused"));
			await run.start();

			stalledReader.lifetime.stall();
			refusedReader.lifetime.fail("refused", refusal);
			await refused.terminal;

			expect(run.status()).toMatchObject({
				subscriptions: [
					{ name: "running", state: { status: "running" } },
					{ name: "stalled", state: { status: "stalled" } },
					{
						name: "refused",
						state: {
							status: "terminal",
							reason: "refused",
							cause: refusal,
						},
					},
				],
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

			local.lifetime.fail("lost");

			expect(await run.ended).toMatchObject({
				status: "terminal",
				reason: "lost",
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

		describe("when a binding is refused and the cleanup of another fails", () => {
			const denied = new Error("subscription inspection refused");
			const cleanup = new Error("close failed");
			let run: Worker;
			let failed: SubscriptionHealth;
			let start: Promise<unknown>;

			beforeEach(() => {
				run = worker(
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
				failed = run.register(subscription("second"));

				start = rejectionOf(run.start());
			});

			afterEach(async () => {
				await start;
			});

			it("fails the startup naming the refusal and the cleanup failure apart", async () => {
				expect(await start).toEqual(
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
			});

			it("ends the refused subscription with the refusal", async () => {
				expect(await failed.terminal).toMatchObject({
					name: "second",
					reason: "refused",
					cause: denied,
				});
			});

			it("ends the worker with the refusal and the cleanup failure", async () => {
				expect(await run.ended).toMatchObject({
					reason: "refused",
					cleanupErrors: [{ subscription: "first", cause: cleanup }],
				});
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

			it("ends a later subscription whose pull fails", async () => {
				second.resolve(failingPull());

				await start;

				expect(await failed.terminal).toMatchObject({
					name: "second",
					status: "terminal",
					cause: fault,
				});
			});

			it("keeps the earlier subscription running when a later pull fails", async () => {
				second.resolve(failingPull());

				await start;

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
			const message = new FakeDeliveredMessage(
				topic,
				"1",
				frame.toBytes(),
				1,
				frame.dispatchedAt.getTime(),
				"topic",
			);
			const run = worker({
				async prepare(_sub, _lease, deliver) {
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
				binding.lifetime.fail("lost", cause);

				expect(await sub.terminal).toMatchObject({
					name: "affected",
					reason: "lost",
					cause,
				});
			});

			it("reports the policy failure", async () => {
				binding.lifetime.fail("lost", cause);

				await sub.terminal;

				expect(probe.policyFailures).toEqual([
					{ name: "Error", message: "policy broke" },
				]);
			});

			it("keeps the worker running until it is stopped", async () => {
				binding.lifetime.fail("lost", cause);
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

		describe("when every subscription's unsubscribe callback throws", () => {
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
