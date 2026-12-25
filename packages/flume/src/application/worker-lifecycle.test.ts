import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type PreparedConsumer } from "../adapter";
import { Envelope } from "../domain/envelope";
import {
	EventId,
	RollbackFailedError,
	type SubscriptionHealth,
	Topic,
	TopologyWriteRefusedError,
	WorkerAlreadyStartedError,
	WorkerEndedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { DeclaredWorker } from "../test-support/declared-worker";
import { DeliveringOnActivation } from "../test-support/delivering-on-activation";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { jsonBytes } from "../test-support/json-bytes";
import { nextTurn } from "../test-support/next-turn";
import { preparedHandle } from "../test-support/prepared-handle";
import { RecordingReader } from "../test-support/recording-reader";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { ScriptedConsumer } from "../test-support/scripted-consumer";
import { FakeClock, FakeProbe } from "../testing";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeServer } from "../testing/fake-server";
import { SettlementFaults } from "../testing/settlement-faults";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { Worker } from "./worker";

const topic = new Topic("jobs");

describe(Worker, () => {
	describe("lifetime", () => {
		let probe: FakeProbe;
		let workers: RunningWorkers;

		beforeEach(async () => {
			const clock = new FakeClock();
			const broker = await connectedBroker(new FakeServer(), { clock });

			probe = new FakeProbe();
			workers = RunningWorkers.over(broker, { clock, probe });
		});

		afterEach(() => workers.stop());

		it("shows a subscription registered before the start as starting", () => {
			const run = workers.create();

			const health = run.register(jobsSubscription("first"));

			expect(health.state).toEqual({ status: "starting" });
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
					{ subscription: "running", state: { status: "running" } },
					{
						subscription: "refused",
						state: {
							status: "terminal",
							reason: "refused",
							cause: refusal,
						},
					},
				],
			});
		});

		it("counts the messages of a subscription as lost when the refusal to recreate its position ends it", async () => {
			const reader = preparedHandle();
			const lost: string[] = [];
			const run = workers.create({
				consumer: consumerBySubscription({ notify: () => reader }),
				lost: ({ name }, resource) => lost.push(`${name} ${resource}`),
			});
			run.register(jobsSubscription("notify"));
			await run.startDeclared();

			reader.lifetime.fail("lost", new TopologyWriteRefusedError("permission"));

			expect(lost).toEqual(["notify messages"]);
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
				storedAtServerMs: frame.dispatchedAt.getTime(),
				route: "topic",
				faults: new SettlementFaults(),
			});
			const consumer = new DeliveringOnActivation(message);
			const run = workers.create({ consumer });
			run.register(jobsSubscription("billing"));

			await run.startDeclared();
			await consumer.delivered;

			expect(message.acked).toBe(true);
		});

		describe("when a later prepare is refused", () => {
			const refusal = new Error("consumer refused");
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
				started = rejectionOf(run.startDeclared());
				await preparingSecond.promise;
			});

			afterEach(async () => {
				second.reject(refusal);
				await started;
			});

			it("holds every pull until all consumers are prepared", () => {
				expect(pulled.calls).toEqual([]);
			});

			it("disposes the prepared consumer without pulling from it", async () => {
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

		describe("when a prepared consumer fails before every consumer is prepared", () => {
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
				started = rejectionOf(run.startDeclared());
				await installing.promise;
			});

			afterEach(async () => {
				later.resolve(preparedHandle());
				await started;
			});

			it("fails the startup naming its subscription", async () => {
				early.lifetime.fail("refused");
				later.resolve(preparedHandle());

				const failure = await started;

				expect(failure).toEqual(
					anError(WorkerEndedError, {
						outcome: expect.objectContaining({
							reason: "refused",
							subscription: "first",
						}),
					}),
				);
			});

			it("ends the worker naming its subscription", async () => {
				early.lifetime.fail("refused");
				later.resolve(preparedHandle());

				await started;

				expect(await run.ended).toMatchObject({
					status: "terminal",
					reason: "refused",
					subscription: "first",
				});
			});

			it("never pulls from any consumer", async () => {
				const second = new RecordingReader();
				early.lifetime.fail("refused");
				later.resolve(second);

				await started;

				expect([...early.calls, ...second.calls]).not.toContain("activate");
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

		describe("when a consumer fails and the cleanup of another fails", () => {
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

			it("fails the startup naming the consumer failure and the cleanup failure apart", async () => {
				expect(await start).toEqual(
					anError(RollbackFailedError, {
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
					subscription: "second",
					reason: "failed",
					cause: denied,
				});
			});

			it("ends the worker with the consumer failure and the cleanup failure", async () => {
				expect(await run.ended).toMatchObject({
					reason: "failed",
					cleanupErrors: [{ subscription: "first", cause: cleanup }],
				});
			});
		});

		describe("while a later consumer is still being prepared", () => {
			let second: PromiseWithResolvers<PreparedConsumer>;
			let reader: RecordingReader;
			let first: SubscriptionHealth;
			let later: SubscriptionHealth;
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
				later = run.register(jobsSubscription("second"));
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

			it("pulls from the committed consumer once every consumer is prepared", async () => {
				second.resolve(preparedHandle());

				await start;

				expect(reader.calls).toEqual(["activate"]);
			});

			it("lists the subscriptions in registration order", async () => {
				second.resolve(preparedHandle());

				await start;

				expect(run.status().subscriptions).toMatchObject([
					{ subscription: "first" },
					{ subscription: "second" },
				]);
			});

			describe("when a later pull fails", () => {
				const fault = new Error("pull unavailable");

				beforeEach(async () => {
					second.resolve(new ScriptedConsumer({ activation: fault }));
					await start;
				});

				it("ends the subscription it fails for", async () => {
					expect(await later.terminal).toMatchObject({
						subscription: "second",
						status: "terminal",
						cause: fault,
					});
				});

				it("keeps the earlier subscription running", () => {
					expect(first.state.status).toBe("running");
				});
			});
		});

		describe("when a consumer that has ended fails to activate", () => {
			it("reports only its ending", async () => {
				const activated = Promise.withResolvers<void>();
				const billing = preparedHandle({ activate: () => activated.promise });
				const run = workers.create({
					consumer: consumerBySubscription({ billing: () => billing }),
				});
				run.register(jobsSubscription("billing"));
				await run.startDeclared();

				billing.lifetime.fail("refused");
				activated.reject(new Error("pull unavailable"));
				await nextTurn();

				expect(probe.subscriptionEndedCalls).toMatchObject([
					{ subscription: "billing", reason: "refused" },
				]);
			});
		});

		describe("when activating one consumer ends a later one", () => {
			it("stops the later one without activating it", async () => {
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
		});
	});
});
