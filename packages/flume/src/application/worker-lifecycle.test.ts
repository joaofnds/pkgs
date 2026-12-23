import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Envelope } from "../domain/envelope";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicSettings } from "../domain/topology-entry";
import {
	type Consumer,
	ConsumerLifetime,
	EventId,
	JsonCodec,
	type PreparedConsumer,
	type Probe,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
	WorkerAlreadyStartedError,
	WorkerEndedError,
	WorkerRollbackFailedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { caught } from "../test-support/caught";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { LateCleanup } from "../test-support/late-cleanup";
import { preparedHandle } from "../test-support/prepared-handle";
import { rejectionOf } from "../test-support/rejection-of";
import { termsOf } from "../test-support/terms-of";
import {
	FakeClock,
	FakeDeliveredMessage,
	FakeProbe,
	FakeRandom,
} from "../testing";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { ServerClock } from "./server-clock";
import { Worker } from "./worker";

const utf8 = new TextEncoder();

const topic = new Topic("jobs");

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

describe(Worker, () => {
	describe("lifetime", () => {
		let runs: Worker[];

		function worker(consumer: Consumer, probe: Probe = new FakeProbe()) {
			const clock = new FakeClock();
			const run = new Worker({
				consumer,
				codec: new JsonCodec(),
				clock,
				serverClock: new ServerClock({ serverTime: async () => 0 }, clock),
				random: new FakeRandom(),
				probe,
				lost: () => {},
			});

			runs.push(run);

			return run;
		}

		beforeEach(() => {
			runs = [];
		});

		afterEach(async () => {
			await Promise.allSettled(
				runs.map((run) => run.stop(AbortSignal.abort())),
			);
		});

		it("shows a subscription registered before the start as starting", () => {
			const run = worker(consumerBySubscription({}));

			const health = run.register(
				billingSubscription({ topic: "jobs", name: "first" }),
			);

			expect(health.state).toEqual({ status: "starting" });
		});

		describe("when stopped while a binding is being prepared", () => {
			let acquired: PromiseWithResolvers<PreparedConsumer>;
			let late: LateCleanup;
			let opened: string[];
			let probe: FakeProbe;
			let run: Worker;
			let first: SubscriptionHealth;
			let second: SubscriptionHealth;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const entered = Promise.withResolvers<void>();

				probe = new FakeProbe();
				acquired = Promise.withResolvers<PreparedConsumer>();
				late = new LateCleanup();
				opened = [];
				run = worker(
					{
						async prepare(sub) {
							opened.push(sub.name);
							entered.resolve();

							return acquired.promise;
						},
					},
					probe,
				);
				first = run.register(
					billingSubscription({ topic: "jobs", name: "first" }),
				);
				second = run.register(
					billingSubscription({ topic: "jobs", name: "second" }),
				);
				started = caught(run.start());
				await entered.promise;
			});

			afterEach(() => {
				acquired.resolve(late.handle());
				late.finish();
			});

			it("hands every stop caller the same promise", () => {
				const stop = run.stop(AbortSignal.abort());

				const again = run.stop(AbortSignal.abort());

				expect(again).toBe(stop);
			});

			it("shows the subscription whose binding is being prepared as stopping", () => {
				run.stop(AbortSignal.abort());

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the subscription stopping until the late binding's cleanup finishes", async () => {
				run.stop(AbortSignal.abort());

				acquired.resolve(late.handle());
				await nextTurn();

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the stop pending until the late binding's cleanup finishes", async () => {
				const stop = run.stop(AbortSignal.abort());

				acquired.resolve(late.handle());

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("disposes a binding acquired after shutdown", async () => {
				run.stop(AbortSignal.abort());

				acquired.resolve(late.handle());

				expect(await late.closing.promise).toBeUndefined();
			});

			it("refuses a start while stopping", async () => {
				run.stop(AbortSignal.abort());

				const restart = run.start();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("aborts the pending start", async () => {
				const stop = run.stop(AbortSignal.abort());

				acquired.resolve(preparedHandle());
				await stop;

				expect(await started).toEqual(
					anError(DOMException, { name: "AbortError" }),
				);
			});

			it("never prepares a later subscription", async () => {
				const stop = run.stop(AbortSignal.abort());

				acquired.resolve(preparedHandle());
				await stop;

				expect(opened).toEqual(["first"]);
			});

			it("stops every subscription", async () => {
				const stop = run.stop(AbortSignal.abort());

				acquired.resolve(preparedHandle());
				await stop;

				expect(first.state.status).toBe("stopped");
				expect(second.state.status).toBe("stopped");
			});

			it("ends stopped", async () => {
				const stop = run.stop(AbortSignal.abort());

				acquired.resolve(preparedHandle());
				await stop;

				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [],
				});
			});

			it("reports no end of a subscription whose late binding was already lost", async () => {
				const stop = run.stop(AbortSignal.abort());
				const lost = preparedHandle();
				lost.lifetime.fail("lost", new TopologyLostError());

				acquired.resolve(lost);
				await stop;

				expect(probe.subscriptionEndings).toEqual([]);
				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [],
				});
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
					consumerBySubscription({
						first: () => ({
							...preparedHandle(),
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
				run.register(billingSubscription({ topic: "jobs", name: "first" }));
				refused = run.register(
					billingSubscription({ topic: "jobs", name: "second" }),
				);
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

		describe("when an admitted subscription's prepare fails", () => {
			const failure = new Error("denied");
			let probe: FakeProbe;
			let sibling: SubscriptionHealth;
			let failed: SubscriptionHealth;
			let admission: unknown;

			beforeEach(async () => {
				probe = new FakeProbe();
				const waiting = billingSubscription({ topic: "jobs", name: "waiting" });
				const run = worker(
					consumerBySubscription({
						sibling: () => preparedHandle(),
						waiting: () => {
							throw failure;
						},
					}),
					probe,
				);

				sibling = run.register(
					billingSubscription({ topic: "jobs", name: "sibling" }),
				);
				failed = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(
						billingSubscription({ topic: "jobs", name: "sibling" }),
					),
					retentions: RETENTIONS,
				});

				admission = await caught(
					run.admit(
						waiting,
						termsOf(billingSubscription({ topic: "jobs", name: "waiting" })),
						RETENTIONS,
					),
				);
			});

			it("settles the admission", () => {
				expect(admission).toBeUndefined();
			});

			it("ends the subscription with the failure", () => {
				expect(failed.state).toMatchObject({
					status: "terminal",
					reason: "failed",
					cause: failure,
				});
			});

			it("reports the subscription's end", () => {
				expect(probe.subscriptionEndings).toMatchObject([
					{ topic: "jobs", subscription: "waiting", reason: "failed" },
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
				const waiting = billingSubscription({ topic: "jobs", name: "waiting" });
				const run = worker(
					consumerBySubscription({ sibling: () => preparedHandle() }),
					probe,
				);

				sibling = run.register(
					billingSubscription({ topic: "jobs", name: "sibling" }),
				);
				lost = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(
						billingSubscription({ topic: "jobs", name: "sibling" }),
					),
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
				expect(probe.subscriptionEndings).toMatchObject([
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
				const waiting = billingSubscription({ topic: "jobs", name: "waiting" });
				const run = worker(consumerBySubscription({}), probe);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(
						billingSubscription({ topic: "jobs", name: "sibling" }),
					),
					retentions: RETENTIONS,
				});
				const stopped = run.stop(AbortSignal.abort());

				run.end({ subscription: waiting, reason: "lost", lost: ["messages"] });
				await stopped;

				expect([health.state, probe.subscriptionEndings]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});

		describe("when a waiting subscription is refused during stop", () => {
			it("leaves it stopped without reporting an end", async () => {
				const probe = new FakeProbe();
				const waiting = billingSubscription({ topic: "jobs", name: "waiting" });
				const run = worker(consumerBySubscription({}), probe);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(
						billingSubscription({ topic: "jobs", name: "sibling" }),
					),
					retentions: RETENTIONS,
				});
				const stopped = run.stop(AbortSignal.abort());

				run.refuse(
					waiting,
					new InvalidDeclarationError({ field: "from", requirement: "new" }),
				);
				await stopped;

				expect([health.state, probe.subscriptionEndings]).toEqual([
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
				const waiting = billingSubscription({ topic: "jobs", name: "waiting" });
				const run = worker(
					consumerBySubscription({
						waiting: () => {
							entered.resolve();
							return preparing.promise;
						},
					}),
					probe,
				);
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(
						billingSubscription({ topic: "jobs", name: "sibling" }),
					),
					retentions: RETENTIONS,
				});
				const admission = run.admit(
					waiting,
					termsOf(billingSubscription({ topic: "jobs", name: "waiting" })),
					RETENTIONS,
				);
				await entered.promise;

				const stopped = run.stop(AbortSignal.abort());
				preparing.reject(new Error("aborted"));
				await Promise.all([admission, stopped]);

				expect([health.state, probe.subscriptionEndings]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});

		describe("when a prepared handle stops before commit", () => {
			let early: ReturnType<typeof preparedHandle>;
			let later: PromiseWithResolvers<PreparedConsumer>;
			let pulled: string[];
			let run: Worker;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const installing = Promise.withResolvers<void>();

				early = preparedHandle();
				later = Promise.withResolvers<PreparedConsumer>();
				pulled = [];
				run = worker(
					consumerBySubscription({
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
				run.register(billingSubscription({ topic: "jobs", name: "first" }));
				run.register(billingSubscription({ topic: "jobs", name: "second" }));
				started = caught(run.start());
				await installing.promise;
			});

			afterEach(async () => {
				later.resolve(preparedHandle());
				await started;
			});

			it("fails the startup naming the stopped subscription", async () => {
				early.lifetime.stop();
				later.resolve(preparedHandle());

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
				later.resolve(preparedHandle());

				await started;

				expect(await run.ended).toMatchObject({
					status: "terminal",
					reason: "failed",
					subscription: "first",
				});
			});

			it("never pulls from any binding", async () => {
				early.lifetime.stop();
				later.resolve(preparedHandle());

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
					consumerBySubscription({
						first: () =>
							preparedHandle(() => {
								throw thrown;
							}),
						second: () => held.handle(),
					}),
				);
				run.register(billingSubscription({ topic: "jobs", name: "first" }));
				run.register(billingSubscription({ topic: "jobs", name: "second" }));
				await run.start();
			});

			afterEach(() => {
				held.finish();
			});

			it("waits for every other cleanup before rejecting", async () => {
				const stop = run.stop(AbortSignal.abort());

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("rejects with the throw attributed to its subscription", async () => {
				const stop = run.stop(AbortSignal.abort());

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
				const stop = run.stop(AbortSignal.abort());

				const other = run.stop(AbortSignal.abort());
				held.finish();
				await caught(stop);

				expect(other).toBe(stop);
			});

			it("ends stopped, naming the stop failure among its cleanup errors", async () => {
				const stop = run.stop(AbortSignal.abort());

				held.finish();
				await caught(stop);

				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [
						anError(ConsumerStopFailedError, {
							subscription: "first",
							cause: thrown,
						}),
					],
				});
			});
		});

		describe("with two subscriptions", () => {
			let a: ReturnType<typeof preparedHandle>;
			let b: ReturnType<typeof preparedHandle>;
			let first: SubscriptionHealth;
			let sibling: SubscriptionHealth;
			let run: Worker;

			beforeEach(async () => {
				a = preparedHandle();
				b = preparedHandle();
				run = worker(consumerBySubscription({ a: () => a, b: () => b }));
				first = run.register(billingSubscription({ topic: "jobs", name: "a" }));
				sibling = run.register(
					billingSubscription({ topic: "jobs", name: "b" }),
				);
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
		});

		it("lists each subscription's state with its cause in its status", async () => {
			const refusedReader = preparedHandle();
			const refusal = new Error("group deleted");
			const run = worker(
				consumerBySubscription({
					running: () => preparedHandle(),
					refused: () => refusedReader,
				}),
			);
			run.register(billingSubscription({ topic: "jobs", name: "running" }));
			const refused = run.register(
				billingSubscription({ topic: "jobs", name: "refused" }),
			);
			await run.start();

			refusedReader.lifetime.fail("refused", refusal);
			await refused.terminal;

			expect(run.status()).toMatchObject({
				subscriptions: [
					{ name: "running", state: { status: "running" } },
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

		it("cancels a queued activation when another consumer isolates the binding", async () => {
			const second = preparedHandle();
			const activity: string[] = [];
			const run = worker(
				consumerBySubscription({
					first: () => ({
						...preparedHandle(),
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
			run.register(billingSubscription({ topic: "jobs", name: "first" }));
			const isolated = run.register(
				billingSubscription({ topic: "jobs", name: "second" }),
			);

			await run.start();
			await isolated.terminal;
			await run.stop(AbortSignal.abort());

			expect(activity).toEqual(["stopped"]);
		});

		describe("when a binding fails and the cleanup of another fails", () => {
			const denied = new Error("subscription inspection refused");
			const cleanup = new Error("close failed");
			let run: Worker;
			let failed: SubscriptionHealth;
			let start: Promise<unknown>;

			beforeEach(() => {
				run = worker(
					consumerBySubscription({
						first: () =>
							preparedHandle(async () => {
								throw cleanup;
							}),
						second: () => {
							throw denied;
						},
					}),
				);
				run.register(billingSubscription({ topic: "jobs", name: "first" }));
				failed = run.register(
					billingSubscription({ topic: "jobs", name: "second" }),
				);

				start = rejectionOf(run.start());
			});

			afterEach(async () => {
				await start;
			});

			it("fails the startup naming the binding failure and the cleanup failure apart", async () => {
				expect(await start).toEqual(
					anError(WorkerRollbackFailedError, {
						failure: denied,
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

			it("ends the failed subscription with its failure", async () => {
				expect(await failed.terminal).toMatchObject({
					name: "second",
					reason: "failed",
					cause: denied,
				});
			});

			it("ends the worker with the binding failure and the cleanup failure", async () => {
				expect(await run.ended).toMatchObject({
					reason: "failed",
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
				const reader = preparedHandle();

				second = Promise.withResolvers<PreparedConsumer>();
				pulling = [];
				run = worker(
					consumerBySubscription({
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
				first = run.register(
					billingSubscription({ topic: "jobs", name: "first" }),
				);
				failed = run.register(
					billingSubscription({ topic: "jobs", name: "second" }),
				);
				start = run.start();
				await prepared.promise;
			});

			afterEach(async () => {
				second.resolve(preparedHandle());
				await start;
			});

			function failingPull(): PreparedConsumer {
				return {
					...preparedHandle(),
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
				payload: utf8.encode(JSON.stringify("invoice")),
			});
			const message = new FakeDeliveredMessage({
				topic,
				id: "1",
				body: frame.toBytes(),
				deliveryCount: 1,
				storedAtMs: frame.dispatchedAt.getTime(),
				route: "topic",
			});
			const run = worker({
				async prepare(_sub, _lease, deliver) {
					const reader = preparedHandle();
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
			run.register(billingSubscription({ topic: "jobs", name: "billing" }));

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
							...preparedHandle(() => {
								throw fault;
							}),
							async activate() {
								entered.resolve();
								await release.promise;
							},
						};
					},
				});
				run.register(billingSubscription({ topic: "jobs", name: "billing" }));
				await run.start();
				await entered.promise;
			});

			afterEach(() => {
				release.resolve();
			});

			it("waits for the activation before the stop settles", async () => {
				const stopping = run.stop(AbortSignal.abort());

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects the stop with the consumer's fault", async () => {
				const stopping = run.stop(AbortSignal.abort());

				release.resolve();

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [{ subscription: "billing", cause: fault }],
				});
			});
		});

		describe("when a subscription observer stops the worker after an activation failure", () => {
			const fault = new Error("cannot pull");
			let notifications: unknown[];
			let sub: SubscriptionHealth;
			let run: Worker;

			beforeEach(() => {
				notifications = [];
				run = worker({
					async prepare() {
						return {
							...preparedHandle(),
							async activate() {
								throw fault;
							},
						};
					},
				});
				sub = run.register(
					billingSubscription({ topic: "jobs", name: "billing" }),
				);
				sub.observeTerminal((outcome) => {
					notifications.push(outcome);
					void run.stop(AbortSignal.abort());
				});
			});

			it("ends the subscription with the activation failure and the worker stopped, since the observer asked for the stop", async () => {
				await run.start();

				expect({
					subscription: await sub.terminal,
					worker: await run.ended,
				}).toMatchObject({
					subscription: { status: "terminal", cause: fault, name: "billing" },
					worker: { status: "stopped" },
				});
			});

			it("notifies the observer of the terminal outcome once", async () => {
				await run.start();

				expect(notifications).toEqual([await sub.terminal]);
			});
		});

		describe("when a reentrant subscription observer stops the worker after a local failure", () => {
			let local: ReturnType<typeof preparedHandle>;
			let run: Worker;

			beforeEach(async () => {
				local = preparedHandle();
				run = worker({
					async prepare() {
						return local;
					},
				});
				const sub = run.register(
					billingSubscription({ topic: "jobs", name: "billing" }),
				);

				sub.observeTerminal(() => run.stop(AbortSignal.abort()));
				await run.start();
			});

			it("ends stopped, since the observer asked for the stop", async () => {
				local.lifetime.fail("refused");

				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [],
				});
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
							...preparedHandle(async () => {
								released.push(sub.name);
							}),
							lifetime: observation,
						};
					},
				});
				run.register(billingSubscription({ topic: "jobs", name: "a" }));
				run.register(billingSubscription({ topic: "jobs", name: "b" }));
				await run.start();
			});

			it("rejects the stop with every unsubscribe fault", async () => {
				const stopping = run.stop(AbortSignal.abort());

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [
						{ subscription: "a", cause: fault },
						{ subscription: "b", cause: fault },
					],
				});
			});

			it("disposes every native handle", async () => {
				await caught(run.stop(AbortSignal.abort()));

				expect(released).toEqual(["a", "b"]);
			});

			it("ends stopped, naming every unsubscribe fault among its cleanup errors", async () => {
				await caught(run.stop(AbortSignal.abort()));

				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [
						anError(ConsumerStopFailedError, {
							subscription: "a",
							cause: fault,
						}),
						anError(ConsumerStopFailedError, {
							subscription: "b",
							cause: fault,
						}),
					],
				});
			});
		});
	});
});
