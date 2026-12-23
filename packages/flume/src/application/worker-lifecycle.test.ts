import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Envelope } from "../domain/envelope";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicSettings } from "../domain/topology-entry";
import {
	EventId,
	JsonCodec,
	type PreparedConsumer,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
	WorkerAlreadyStartedError,
	WorkerEndedError,
	WorkerRollbackFailedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { caught } from "../test-support/caught";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { DeliveringOnActivation } from "../test-support/delivering-on-activation";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { FailingUnsubscribes } from "../test-support/failing-unsubscribes";
import { HeldPreparation } from "../test-support/held-preparation";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { jsonBytes } from "../test-support/json-bytes";
import { LateCleanup } from "../test-support/late-cleanup";
import { preparedHandle } from "../test-support/prepared-handle";
import { RecordingReader } from "../test-support/recording-reader";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { ScriptedConsumer } from "../test-support/scripted-consumer";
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
		let workers: RunningWorkers;

		beforeEach(() => {
			const clock = new FakeClock();

			workers = new RunningWorkers({
				consumer: consumerBySubscription({}),
				codec: new JsonCodec(),
				clock,
				serverClock: new ServerClock({ serverTime: async () => 0 }, clock),
				random: new FakeRandom(),
				probe: new FakeProbe(),
				lost: () => {},
			});
		});

		afterEach(() => workers.stop());

		it("shows a subscription registered before the start as starting", () => {
			const run = workers.create();

			const health = run.register(jobsSubscription("first"));

			expect(health.state).toEqual({ status: "starting" });
		});

		describe("when stopped while a binding is being prepared", () => {
			let preparation: HeldPreparation;
			let late: LateCleanup;
			let probe: FakeProbe;
			let run: Worker;
			let first: SubscriptionHealth;
			let second: SubscriptionHealth;
			let started: Promise<unknown>;

			beforeEach(async () => {
				probe = new FakeProbe();
				preparation = new HeldPreparation();
				late = new LateCleanup();
				run = workers.create({ consumer: preparation, probe });
				first = run.register(jobsSubscription("first"));
				second = run.register(jobsSubscription("second"));
				started = caught(run.start());
				await preparation.entered;
			});

			afterEach(() => {
				preparation.finish(late.handle());
				late.finish();
			});

			it("hands every stop caller the same promise", () => {
				const stop = run.stop(AbortSignal.abort());

				const again = run.stop(AbortSignal.abort());

				expect(again).toBe(stop);
			});

			it("shows the subscription whose binding is being prepared as stopping", () => {
				void run.stop(AbortSignal.abort());

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the subscription stopping until the late binding's cleanup finishes", async () => {
				void run.stop(AbortSignal.abort());

				preparation.finish(late.handle());
				await nextTurn();

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the stop pending until the late binding's cleanup finishes", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(late.handle());

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("disposes a binding acquired after shutdown", async () => {
				void run.stop(AbortSignal.abort());

				preparation.finish(late.handle());

				expect(await late.closing.promise).toBeUndefined();
			});

			it("refuses a start while stopping", async () => {
				void run.stop(AbortSignal.abort());

				const restart = run.start();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("aborts the pending start", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(preparedHandle());
				await stop;

				expect(await started).toEqual(
					anError(DOMException, { name: "AbortError" }),
				);
			});

			it("never prepares a later subscription", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(preparedHandle());
				await stop;

				expect(preparation.opened).toEqual(["first"]);
			});

			it("stops every subscription", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(preparedHandle());
				await stop;

				expect(first.state.status).toBe("stopped");
				expect(second.state.status).toBe("stopped");
			});

			it("ends stopped", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(preparedHandle());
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

				preparation.finish(lost);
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
			let pulled: RecordingReader;
			let run: Worker;
			let refused: SubscriptionHealth;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const preparingSecond = Promise.withResolvers<void>();

				second = Promise.withResolvers<PreparedConsumer>();
				pulled = new RecordingReader();
				run = workers.create({
					consumer: consumerBySubscription({
						first: () => pulled,
						second: () => {
							preparingSecond.resolve();
							return second.promise;
						},
					}),
				});
				run.register(jobsSubscription("first"));
				refused = run.register(jobsSubscription("second"));
				started = caught(run.start());
				await preparingSecond.promise;
			});

			afterEach(async () => {
				second.reject(refusal);
				await started;
			});

			it("holds every pull until all bindings are prepared", () => {
				expect(pulled.calls).toEqual([]);
			});

			it("disposes the prepared binding without pulling from it", async () => {
				second.reject(refusal);

				await started;

				expect(pulled.calls).toEqual(["stop"]);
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
				const waiting = jobsSubscription("waiting");
				const run = workers.create({
					consumer: consumerBySubscription({
						sibling: () => preparedHandle(),
						waiting: () => {
							throw failure;
						},
					}),
					probe,
				});

				sibling = run.register(jobsSubscription("sibling"));
				failed = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(jobsSubscription("sibling")),
					retentions: RETENTIONS,
				});

				admission = await caught(
					run.admit(waiting, termsOf(jobsSubscription("waiting")), RETENTIONS),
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
				const waiting = jobsSubscription("waiting");
				const run = workers.create({
					consumer: consumerBySubscription({ sibling: () => preparedHandle() }),
					probe,
				});

				sibling = run.register(jobsSubscription("sibling"));
				lost = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(jobsSubscription("sibling")),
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
				const waiting = jobsSubscription("waiting");
				const run = workers.create({ probe });
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(jobsSubscription("sibling")),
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
				const waiting = jobsSubscription("waiting");
				const run = workers.create({ probe });
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(jobsSubscription("sibling")),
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
				const waiting = jobsSubscription("waiting");
				const run = workers.create({
					consumer: consumerBySubscription({
						waiting: () => {
							entered.resolve();
							return preparing.promise;
						},
					}),
					probe,
				});
				const health = run.register(waiting);
				await run.start({
					waiting: [waiting],
					ended: [],
					terms: termsOf(jobsSubscription("sibling")),
					retentions: RETENTIONS,
				});
				const admission = run.admit(
					waiting,
					termsOf(jobsSubscription("waiting")),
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
			let early: RecordingReader;
			let later: PromiseWithResolvers<PreparedConsumer>;
			let run: Worker;
			let started: Promise<unknown>;

			beforeEach(async () => {
				const installing = Promise.withResolvers<void>();

				early = new RecordingReader();
				later = Promise.withResolvers<PreparedConsumer>();
				run = workers.create({
					consumer: consumerBySubscription({
						first: () => early,
						second: () => {
							installing.resolve();
							return later.promise;
						},
					}),
				});
				run.register(jobsSubscription("first"));
				run.register(jobsSubscription("second"));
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

				expect(early.calls).not.toContain("activate");
			});
		});

		describe("when one consumer's stop throws synchronously", () => {
			const thrown = new Error("sync stop");
			let held: LateCleanup;
			let run: Worker;

			beforeEach(async () => {
				held = new LateCleanup();
				run = workers.create({
					consumer: consumerBySubscription({
						first: () =>
							preparedHandle({
								stop: () => {
									throw thrown;
								},
							}),
						second: () => held.handle(),
					}),
				});
				run.register(jobsSubscription("first"));
				run.register(jobsSubscription("second"));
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
				run = workers.create({
					consumer: consumerBySubscription({ a: () => a, b: () => b }),
				});
				first = run.register(jobsSubscription("a"));
				sibling = run.register(jobsSubscription("b"));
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
			const run = workers.create({
				consumer: consumerBySubscription({
					running: () => preparedHandle(),
					refused: () => refusedReader,
				}),
			});
			run.register(jobsSubscription("running"));
			const refused = run.register(jobsSubscription("refused"));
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
			const second = new RecordingReader();
			const run = workers.create({
				consumer: consumerBySubscription({
					first: () =>
						preparedHandle({
							activate: async () => second.lifetime.fail("refused"),
						}),
					second: () => second,
				}),
			});
			run.register(jobsSubscription("first"));
			const isolated = run.register(jobsSubscription("second"));

			await run.start();
			await isolated.terminal;
			await run.stop(AbortSignal.abort());

			expect(second.calls).toEqual(["stop"]);
		});

		describe("when a binding fails and the cleanup of another fails", () => {
			const denied = new Error("subscription inspection refused");
			const cleanup = new Error("close failed");
			let run: Worker;
			let failed: SubscriptionHealth;
			let start: Promise<unknown>;

			beforeEach(() => {
				run = workers.create({
					consumer: consumerBySubscription({
						first: () =>
							preparedHandle({
								stop: async () => {
									throw cleanup;
								},
							}),
						second: () => {
							throw denied;
						},
					}),
				});
				run.register(jobsSubscription("first"));
				failed = run.register(jobsSubscription("second"));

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
			let reader: RecordingReader;
			let first: SubscriptionHealth;
			let failed: SubscriptionHealth;
			let run: Worker;
			let start: Promise<void>;

			beforeEach(async () => {
				const prepared = Promise.withResolvers<void>();

				reader = new RecordingReader();
				second = Promise.withResolvers<PreparedConsumer>();
				run = workers.create({
					consumer: consumerBySubscription({
						first: () => reader,
						second: () => {
							prepared.resolve();
							return second.promise;
						},
					}),
				});
				first = run.register(jobsSubscription("first"));
				failed = run.register(jobsSubscription("second"));
				start = run.start();
				await prepared.promise;
			});

			afterEach(async () => {
				second.resolve(preparedHandle());
				await start;
			});

			it("asks for no native read", () => {
				expect(reader.calls).toEqual([]);
			});

			it("refuses a second start", async () => {
				const restart = run.start();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("ends a later subscription whose pull fails", async () => {
				second.resolve(new ScriptedConsumer({ activation: fault }));

				await start;

				expect(await failed.terminal).toMatchObject({
					name: "second",
					status: "terminal",
					cause: fault,
				});
			});

			it("keeps the earlier subscription running when a later pull fails", async () => {
				second.resolve(new ScriptedConsumer({ activation: fault }));

				await start;

				expect(first.state.status).toBe("running");
			});

			it("pulls from the committed binding once every binding is prepared", async () => {
				second.resolve(new ScriptedConsumer({ activation: fault }));

				await start;

				expect(reader.calls).toEqual(["activate"]);
			});

			it("lists the subscriptions in registration order", async () => {
				second.resolve(new ScriptedConsumer({ activation: fault }));

				await start;

				expect(run.status().subscriptions).toMatchObject([
					{ name: "first" },
					{ name: "second" },
				]);
			});
		});

		it("acknowledges a message delivered before activation returns", async () => {
			const frame = new Envelope({
				id: new EventId({ producer: "fixture", value: "job" }),
				dispatchedAt: new Date(0),
				payload: jsonBytes("invoice"),
			});
			const message = new FakeDeliveredMessage({
				topic,
				id: "1",
				body: frame.toBytes(),
				deliveryCount: 1,
				storedAtMs: frame.dispatchedAt.getTime(),
				route: "topic",
			});
			const consumer = new DeliveringOnActivation(message);
			const run = workers.create({ consumer });
			run.register(jobsSubscription("billing"));

			await run.start();
			await consumer.delivered;

			expect(message.acked).toBe(true);
		});

		describe("when a consumer with an outstanding activation throws on stop", () => {
			const fault = new Error("close failed");
			let release: PromiseWithResolvers<void>;
			let run: Worker;

			beforeEach(async () => {
				const entered = Promise.withResolvers<void>();

				release = Promise.withResolvers<void>();
				run = workers.create({
					consumer: consumerBySubscription({
						billing: () =>
							preparedHandle({
								activate: async () => {
									entered.resolve();
									await release.promise;
								},
								stop: () => {
									throw fault;
								},
							}),
					}),
				});
				run.register(jobsSubscription("billing"));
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
				run = workers.create({
					consumer: consumerBySubscription({
						billing: () => new ScriptedConsumer({ activation: fault }),
					}),
				});
				sub = run.register(jobsSubscription("billing"));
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
				run = workers.create({
					consumer: consumerBySubscription({ billing: () => local }),
				});
				const sub = run.register(jobsSubscription("billing"));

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
			let consumer: FailingUnsubscribes;
			let run: Worker;

			beforeEach(async () => {
				consumer = new FailingUnsubscribes(fault);
				run = workers.create({ consumer });
				run.register(jobsSubscription("a"));
				run.register(jobsSubscription("b"));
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

				expect(consumer.released).toEqual(["a", "b"]);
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
