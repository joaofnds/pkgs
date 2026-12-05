import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { nextTurn } from "../test-support/event-loop-turn";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { UNGUARDED } from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { DeclarationWait } from "./declaration-wait";
import { Declarer } from "./declarer";
import { TopologyEnd } from "./topology-end";

const topic = new Topic("orders");

describe(DeclarationWait, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let store: GatedTopologyStore;
	let admitted: Subscription[];
	let ended: TopologyEnd[];
	let refused: { subscription: Subscription; field: string }[];
	let drift: TopologyDriftObservation[];
	let wait: DeclarationWait;
	let charge: Subscription;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer();
		store = new GatedTopologyStore(server, clock, UNGUARDED);
		admitted = [];
		ended = [];
		refused = [];
		drift = [];
		wait = new DeclarationWait({
			clock,
			declarer: new Declarer(store),
			admit: async (subscription) => {
				admitted.push(subscription);
			},
			end: (end) => {
				ended.push(end);
			},
			refuse: (subscription, cause) => {
				refused.push({ subscription, field: cause.field });
			},
			drifted: (observed) => {
				drift.push(...observed);
			},
		});
		charge = billing("charge");
	});

	function billing(
		name: string,
		from: SubscriptionStart = "new",
		maxAttempts = 1,
	): Subscription {
		return new Subscription({
			topic,
			namespace: "billing",
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts }),
			delivery: DeliveryMode.Competing,
			from,
		});
	}

	function ownerDeclaresTopic(
		subscriptions: readonly Subscription[] = [],
	): Promise<unknown> {
		return new Declarer(store).declare({
			topics: [
				new TopicDeclaration({
					topic,
					owner: "orders",
					retention: Retention.DEFAULT,
				}),
			],
			subscriptions,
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

	describe("when the entry a re-read finds records other settings", () => {
		it("reports the difference as drift and admits the subscription", async () => {
			wait.start([charge]);
			await ownerDeclaresTopic([billing("charge", "new", 3)]);

			await periodPasses();

			expect({ admitted, drift }).toEqual({
				admitted: [charge],
				drift: [
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						field: "maxAttempts",
						declared: 1,
						actual: 3,
					},
				],
			});
		});
	});

	describe("when a re-read finds the subscription's position deleted", () => {
		it("ends it as lost instead of admitting it", async () => {
			await ownerDeclaresTopic([charge]);
			server.deletePosition(charge);
			wait.start([charge]);

			await periodPasses();

			expect({ admitted, ended }).toEqual({
				admitted: [],
				ended: [{ subscription: charge, reason: "lost" }],
			});
		});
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

	describe("when a re-read refuses the subscription's declaration", () => {
		it("refuses it instead of admitting it", async () => {
			const archive = billing("archive", "retained");
			wait.start([archive]);
			await ownerDeclaresTopic();

			await periodPasses();

			expect({ admitted, refused }).toEqual({
				admitted: [],
				refused: [{ subscription: archive, field: "from" }],
			});
		});
	});

	describe("when the re-read of one subscription fails", () => {
		it("admits the others the same period", async () => {
			const refund = billing("refund");
			wait.start([charge, refund]);
			await ownerDeclaresTopic();
			store.failNextRead(new Error("connection reset"));

			await periodPasses();

			expect(admitted).toEqual([refund]);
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
