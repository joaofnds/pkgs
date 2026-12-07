import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { nextTurn } from "../test-support/event-loop-turn";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { UNGUARDED } from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { Declarer } from "./declarer";
import { EntryReread } from "./entry-reread";
import { ServerClock } from "./server-clock";
import { TopologyObservation } from "./topology-observation";

const topic = new Topic("orders");
const maxAttemptsDrift = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	field: "maxAttempts",
	declared: 7,
	actual: 3,
};

function charge(maxAttempts: number): Subscription {
	return new Subscription({
		topic,
		namespace: "billing",
		name: "charge",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts }),
		delivery: DeliveryMode.Competing,
	});
}

describe(EntryReread, () => {
	let clock: FakeClock;
	let store: GatedTopologyStore;
	let reads: TopologyObservation[];
	let failures: unknown[];
	let reread: EntryReread;

	beforeEach(async () => {
		clock = new FakeClock();
		const server = new FakeServer();
		store = new GatedTopologyStore(server, clock, UNGUARDED);
		await new Declarer(store).declare({
			topics: [
				new TopicDeclaration({
					topic,
					owner: "billing",
					retention: Retention.DEFAULT,
				}),
			],
			subscriptions: [charge(3)],
		});
		reads = [];
		failures = [];
		reread = new EntryReread({
			clock,
			serverClock: new ServerClock(store, clock),
			declarer: new Declarer(store),
			declaration: () => ({ topics: [], subscriptions: [charge(7)] }),
			emitted: () => [],
			read: (observation) => {
				reads.push(observation);
			},
			failed: (cause) => {
				failures.push(cause);
			},
		});
	});

	async function periodPasses(): Promise<void> {
		clock.advance(60_000);
		await nextTurn();
	}

	it("hands over what the record holds differently each period", async () => {
		reread.start();

		await periodPasses();
		await periodPasses();

		expect(reads.map(({ drift }) => drift)).toEqual([
			[maxAttemptsDrift],
			[maxAttemptsDrift],
		]);
	});

	describe("when an entry cannot be read", () => {
		const reset = new Error("connection reset");

		function observed() {
			return reads.map(({ drift, unread }) => ({
				drift,
				unread: unread.map(({ source, cause }) => ({ source, cause })),
			}));
		}

		beforeEach(async () => {
			reread.start();
			store.failNextRead(reset);

			await periodPasses();
		});

		it("hands it over with its error", () => {
			expect(observed()).toEqual([
				{
					drift: [],
					unread: [
						{
							source: {
								topic: "orders",
								namespace: "billing",
								subscription: "charge",
							},
							cause: reset,
						},
					],
				},
			]);
		});

		it("re-reads it again the next period", async () => {
			await periodPasses();

			expect(observed()[1]).toEqual({ drift: [maxAttemptsDrift], unread: [] });
		});
	});

	describe("when a re-read fails before it reads any entry", () => {
		const reset = new Error("connection reset");

		beforeEach(async () => {
			reread.start();
			store.failNextServerTime(reset);

			await periodPasses();
		});

		it("hands over the error", () => {
			expect(failures).toEqual([reset]);
		});

		it("re-reads again the next period", async () => {
			await periodPasses();

			expect(reads).toHaveLength(1);
		});
	});

	describe("when stopped", () => {
		it("leaves no re-read pending", () => {
			reread.start();

			reread.stop();

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when stopped during a re-read", () => {
		it("schedules no further re-read", async () => {
			reread.start();
			store.hold();
			clock.advance(60_000);

			reread.stop();
			store.release();
			await nextTurn();

			expect(clock.pendingTimers).toBe(0);
		});

		it("hands over nothing the re-read finds after the stop", async () => {
			reread.start();
			store.hold();
			clock.advance(60_000);
			store.failNextRead(new Error("connection closed"));

			reread.stop();
			store.release();
			await nextTurn();

			expect(reads).toEqual([]);
		});
	});
});
