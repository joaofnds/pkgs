import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type PreparedConsumer } from "../adapter";
import {
	type SubscriptionHealth,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "../index";
import { connectedBroker } from "../test-support/connected-broker";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { declaredSettings } from "../test-support/declared-settings";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { preparedHandle } from "../test-support/prepared-handle";
import { RunningWorkers } from "../test-support/running-workers";
import { FakeClock, FakeProbe } from "../testing";
import { FakeServer } from "../testing/fake-server";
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

		describe("when an admitted subscription's prepare fails", () => {
			const failure = new Error("denied");
			let probe: FakeProbe;
			let sibling: SubscriptionHealth;
			let failed: SubscriptionHealth;
			let admission: Promise<void>;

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
				await run.startDeclared(waiting);

				admission = run.admit(waiting, declaredSettings(waiting));
				await admission;
			});

			it("ends the subscription with the failure", () => {
				expect(failed.state).toMatchObject({
					status: "terminal",
					reason: "failed",
					cause: failure,
				});
			});

			it("reports the subscription's end", () => {
				expect(probe.subscriptionEndedCalls).toMatchObject([
					{ topic: "jobs", subscription: "waiting", reason: "failed" },
				]);
			});

			it("keeps its sibling running", () => {
				expect(sibling.state).toEqual({ status: "running" });
			});
		});

		it("ends an admitted subscription with reason permission when the server denies its prepare", async () => {
			const denial = new TopologyWriteRefusedError("permission");
			const waiting = jobsSubscription("waiting");
			const run = workers.create({
				consumer: consumerBySubscription({
					waiting: () => {
						throw denial;
					},
				}),
			});
			const health = run.register(waiting);
			await run.startDeclared(waiting);

			await run.admit(waiting, declaredSettings(waiting));

			expect(health.state).toEqual({
				status: "terminal",
				reason: "permission",
				cause: denial,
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
				await run.startDeclared(waiting);

				run.end({
					subscription: waiting,
					ending: { reason: "lost", lost: ["messages"] },
				});
			});

			it("ends the subscription as lost", () => {
				expect(lost.state).toEqual({
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				});
			});

			it("reports the subscription's end", () => {
				expect(probe.subscriptionEndedCalls).toMatchObject([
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
				await run.startDeclared(waiting);
				const stopped = run.stop(AbortSignal.abort());

				run.end({
					subscription: waiting,
					ending: { reason: "lost", lost: ["messages"] },
				});
				await stopped;

				expect([health.state, probe.subscriptionEndedCalls]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});

		describe("when a waiting subscription is refused before its admission", () => {
			it("prepares no consumer for it", async () => {
				const prepared = preparedHandle();
				const preparations: PreparedConsumer[] = [];
				const waiting = jobsSubscription("waiting");
				const run = workers.create({
					consumer: consumerBySubscription({
						waiting: () => {
							preparations.push(prepared);
							return prepared;
						},
					}),
				});
				run.register(waiting);
				await run.startDeclared(waiting);
				run.refuse(waiting, new TopologyReadRefusedError("permission"));

				await run.admit(waiting, declaredSettings(waiting));

				expect(preparations).toEqual([]);
			});
		});

		describe("when a waiting subscription is refused during stop", () => {
			it("leaves it stopped without reporting an end", async () => {
				const probe = new FakeProbe();
				const waiting = jobsSubscription("waiting");
				const run = workers.create({ probe });
				const health = run.register(waiting);
				await run.startDeclared(waiting);
				const stopped = run.stop(AbortSignal.abort());

				run.refuse(waiting, new TopologyReadRefusedError("permission"));
				await stopped;

				expect([health.state, probe.subscriptionEndedCalls]).toEqual([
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
				await run.startDeclared(waiting);
				const admission = run.admit(waiting, declaredSettings(waiting));
				await entered.promise;

				const stopped = run.stop(AbortSignal.abort());
				preparing.reject(new Error("aborted"));
				await Promise.all([admission, stopped]);

				expect([health.state, probe.subscriptionEndedCalls]).toEqual([
					{ status: "stopped" },
					[],
				]);
			});
		});
	});
});
