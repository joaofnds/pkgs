import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Envelope } from "../domain/envelope";
import {
	EventId,
	JsonCodec,
	type PreparedConsumer,
	type SubscriptionHealth,
	Topic,
	WorkerAlreadyStartedError,
	WorkerEndedError,
	WorkerRollbackFailedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { caught } from "../test-support/caught";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { DeclaredWorker } from "../test-support/declared-worker";
import { DeliveringOnActivation } from "../test-support/delivering-on-activation";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { jsonBytes } from "../test-support/json-bytes";
import { preparedHandle } from "../test-support/prepared-handle";
import { RecordingReader } from "../test-support/recording-reader";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { ScriptedConsumer } from "../test-support/scripted-consumer";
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

		describe("when a later prepare is refused", () => {
			const refusal = new Error("binding refused");
			let second: PromiseWithResolvers<PreparedConsumer>;
			let pulled: RecordingReader;
			let run: DeclaredWorker;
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
				started = caught(run.startDeclared());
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

		describe("when a prepared handle stops before commit", () => {
			let early: RecordingReader;
			let later: PromiseWithResolvers<PreparedConsumer>;
			let run: DeclaredWorker;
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
				started = caught(run.startDeclared());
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

		describe("with two subscriptions", () => {
			let a: ReturnType<typeof preparedHandle>;
			let b: ReturnType<typeof preparedHandle>;
			let first: SubscriptionHealth;
			let sibling: SubscriptionHealth;
			let run: DeclaredWorker;

			beforeEach(async () => {
				a = preparedHandle();
				b = preparedHandle();
				run = workers.create({
					consumer: consumerBySubscription({ a: () => a, b: () => b }),
				});
				first = run.register(jobsSubscription("a"));
				sibling = run.register(jobsSubscription("b"));
				await run.startDeclared();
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
			await run.startDeclared();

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

			await run.startDeclared();
			await isolated.terminal;
			await run.stop(AbortSignal.abort());

			expect(second.calls).toEqual(["stop"]);
		});

		describe("when a binding fails and the cleanup of another fails", () => {
			const denied = new Error("subscription inspection refused");
			const cleanup = new Error("close failed");
			let run: DeclaredWorker;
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

				start = rejectionOf(run.startDeclared());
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
			let run: DeclaredWorker;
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
				start = run.startDeclared();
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
				const restart = run.startDeclared();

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

			await run.startDeclared();
			await consumer.delivered;

			expect(message.acked).toBe(true);
		});
	});
});
