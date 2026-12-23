import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicSettings } from "../domain/topology-entry";
import {
	JsonCodec,
	type PreparedConsumer,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
} from "../index";
import { caught } from "../test-support/caught";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { jobsSubscription } from "../test-support/jobs-subscription";
import { preparedHandle } from "../test-support/prepared-handle";
import { RunningWorkers } from "../test-support/running-workers";
import { termsOf } from "../test-support/terms-of";
import { FakeClock, FakeProbe, FakeRandom } from "../testing";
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
	});
});
