import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { StoredEntry, TopologyEntryAddress } from "../ports/topology-store";
import { nextTurn } from "../test-support/event-loop-turn";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore } from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { DeclarationWait } from "./declaration-wait";
import { Declarer } from "./declarer";

const topic = new Topic("orders");

class GatedTopologyStore extends FakeTopologyStore {
	private gate?: PromiseWithResolvers<void>;
	private failure?: unknown;

	hold(): void {
		this.gate = Promise.withResolvers<void>();
	}

	release(): void {
		this.gate?.resolve();
	}

	failNextRead(error: unknown): void {
		this.failure = error;
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		await this.gate?.promise;
		const failure = this.failure;
		this.failure = undefined;
		if (failure !== undefined) throw failure;

		return super.readEntry(address);
	}
}

describe(DeclarationWait, () => {
	let clock: FakeClock;
	let store: GatedTopologyStore;
	let admitted: Subscription[];
	let wait: DeclarationWait;
	let charge: Subscription;

	beforeEach(() => {
		clock = new FakeClock();
		store = new GatedTopologyStore(new FakeServer(), clock, () => {});
		admitted = [];
		wait = new DeclarationWait(
			clock,
			new Declarer(store),
			async (subscription) => {
				admitted.push(subscription);
			},
			() => {},
		);
		charge = new Subscription({
			topic,
			namespace: "billing",
			name: "charge",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});
	});

	function ownerDeclaresTopic(): Promise<unknown> {
		return new Declarer(store).declare({
			topics: [
				new TopicDeclaration({
					topic,
					owner: "orders",
					retention: Retention.DEFAULT,
				}),
			],
			subscriptions: [],
		});
	}

	async function periodPasses(): Promise<void> {
		clock.advance(60_000);
		await nextTurn();
	}

	it("admits a subscription once its topic is declared and a period passes", async () => {
		wait.start([charge]);
		await ownerDeclaresTopic();

		await periodPasses();

		expect(admitted).toEqual([charge]);
	});

	describe("when a re-read fails", () => {
		it("re-reads again the next period", async () => {
			wait.start([charge]);
			await ownerDeclaresTopic();
			store.failNextRead(new Error("connection reset"));
			await periodPasses();

			await periodPasses();

			expect(admitted).toEqual([charge]);
		});
	});

	describe("when stopped", () => {
		it("leaves no re-read pending", () => {
			wait.start([charge]);

			wait.stop();

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when stopped during a re-read", () => {
		it("schedules no further re-read", async () => {
			wait.start([charge]);
			store.hold();
			clock.advance(60_000);

			wait.stop();
			store.release();
			await nextTurn();

			expect(clock.pendingTimers).toBe(0);
		});
	});
});
