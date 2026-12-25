import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type SubscriptionHealth,
	TopologyLostError,
	WorkerAlreadyStartedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { DeclaredWorker } from "../test-support/declared-worker";
import { HeldPreparation } from "../test-support/held-preparation";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { LateCleanup } from "../test-support/late-cleanup";
import { nextTurn } from "../test-support/next-turn";
import { preparedHandle } from "../test-support/prepared-handle";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeClock, FakeProbe } from "../testing";
import { FakeServer } from "../testing/fake-server";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { Worker } from "./worker";

describe(Worker, () => {
	describe("lifetime", () => {
		let workers: RunningWorkers;

		beforeEach(async () => {
			const clock = new FakeClock();
			const broker = await connectedBroker(new FakeServer(), { clock });

			workers = RunningWorkers.over(broker, { clock, probe: new FakeProbe() });
		});

		afterEach(() => workers.stop());

		describe("when stopped while a consumer is being prepared", () => {
			let preparation: HeldPreparation;
			let late: LateCleanup;
			let probe: FakeProbe;
			let run: DeclaredWorker;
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
				started = rejectionOf(run.startDeclared());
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

			it("shows the subscription whose consumer is being prepared as stopping", () => {
				void run.stop(AbortSignal.abort());

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the subscription stopping until the late consumer's cleanup finishes", async () => {
				void run.stop(AbortSignal.abort());

				preparation.finish(late.handle());
				await nextTurn();

				expect(first.state.status).toBe("stopping");
			});

			it("keeps the stop pending until the late consumer's cleanup finishes", async () => {
				const stop = run.stop(AbortSignal.abort());

				preparation.finish(late.handle());

				expect(await settlesWithinATurn(stop)).toBe(false);
			});

			it("disposes a consumer acquired after shutdown", async () => {
				void run.stop(AbortSignal.abort());

				preparation.finish(late.handle());

				expect(await late.closing.promise).toBeUndefined();
			});

			it("refuses a start while stopping", async () => {
				void run.stop(AbortSignal.abort());

				const restart = run.startDeclared();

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

			it("reports no end of a subscription whose late consumer was already lost", async () => {
				const stop = run.stop(AbortSignal.abort());
				const lost = preparedHandle();
				lost.lifetime.fail(
					"lost",
					new TopologyLostError({ lost: ["messages"] }),
				);

				preparation.finish(lost);
				await stop;

				expect(probe.subscriptionEndedCalls).toEqual([]);
				expect(await run.ended).toEqual({
					status: "stopped",
					cleanupErrors: [],
				});
			});
		});

		describe("when one consumer's stop throws synchronously", () => {
			const thrown = new Error("sync stop");
			let held: LateCleanup;
			let run: DeclaredWorker;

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
				await run.startDeclared();
			});

			afterEach(() => {
				held.finish();
			});

			it("waits for every other cleanup before rejecting", async () => {
				const stop = rejectionOf(run.stop(AbortSignal.abort()));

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
				await rejectionOf(stop);

				expect(other).toBe(stop);
			});

			it("ends stopped, naming the stop failure among its cleanup errors", async () => {
				const stop = run.stop(AbortSignal.abort());

				held.finish();
				await rejectionOf(stop);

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

		describe("when an outstanding activation fails during the stop", () => {
			it("ends the subscription as stopped", async () => {
				const activated = Promise.withResolvers<void>();
				const run = workers.create({
					consumer: consumerBySubscription({
						billing: () =>
							preparedHandle({ activate: () => activated.promise }),
					}),
				});
				const billing = run.register(jobsSubscription("billing"));
				await run.startDeclared();

				const stopping = run.stop(AbortSignal.abort());
				activated.reject(new Error("pull unavailable"));
				await stopping;

				expect(await billing.terminal).toMatchObject({ status: "stopped" });
			});
		});

		describe("when a consumer with an outstanding activation throws on stop", () => {
			const fault = new Error("close failed");
			let release: PromiseWithResolvers<void>;
			let billing: SubscriptionHealth;
			let run: DeclaredWorker;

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
				billing = run.register(jobsSubscription("billing"));
				await run.startDeclared();
				await entered.promise;
			});

			afterEach(() => {
				release.resolve();
			});

			it("waits for the activation before the stop settles", async () => {
				const stopping = rejectionOf(run.stop(AbortSignal.abort()));

				expect(await settlesWithinATurn(stopping)).toBe(false);
			});

			it("rejects the stop with the consumer's fault", async () => {
				const stopping = run.stop(AbortSignal.abort());

				release.resolve();

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [{ subscription: "billing", cause: fault }],
				});
			});

			it("ends the subscription with the consumer's fault", async () => {
				const stopping = rejectionOf(run.stop(AbortSignal.abort()));

				release.resolve();
				await stopping;

				expect(await billing.terminal).toMatchObject({
					status: "terminal",
					reason: "failed",
					cause: fault,
				});
			});
		});
	});
});
