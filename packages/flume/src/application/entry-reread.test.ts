import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { nextTurn } from "../test-support/event-loop-turn";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { UNGUARDED } from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { Declarer } from "./declarer";
import { EntryReread } from "./entry-reread";

const topic = new Topic("orders");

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
	let reads: (readonly TopologyDriftObservation[])[];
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
		reread = new EntryReread({
			clock,
			declarer: new Declarer(store),
			declaration: () => ({ topics: [], subscriptions: [charge(7)] }),
			read: (drift) => {
				reads.push(drift);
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

		expect(reads).toEqual([
			[
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "maxAttempts",
					declared: 7,
					actual: 3,
				},
			],
			[
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "maxAttempts",
					declared: 7,
					actual: 3,
				},
			],
		]);
	});

	describe("when a re-read fails", () => {
		it("hands over nothing and re-reads again the next period", async () => {
			reread.start();
			store.failNextRead(new Error("connection reset"));
			await periodPasses();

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
	});
});
