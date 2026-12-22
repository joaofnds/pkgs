import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { nextTurn } from "../test-support/event-loop-turn";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { UNGUARDED } from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { DeclarationMode } from "./declaration-mode";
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
	let refused: { subscription: Subscription; cause: unknown }[];
	let failed: { subscription: Subscription; cause: unknown }[];
	let drift: TopologyDriftObservation[];
	let handedOff: { subscription: Subscription; mode: DeclarationMode }[];
	let endedElsewhere: Set<Subscription>;
	let wait: DeclarationWait;
	let charge: Subscription;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer();
		store = new GatedTopologyStore(server, clock, UNGUARDED);
		admitted = [];
		ended = [];
		refused = [];
		failed = [];
		drift = [];
		handedOff = [];
		endedElsewhere = new Set();
		wait = waiting(() => 60_000);
		charge = billing("charge");
	});

	function waiting(delayMs: (failedSettles: number) => number) {
		return new DeclarationWait({
			clock,
			keeps: "declaration",
			waits: (subscription) => !endedElsewhere.has(subscription),
			handOff: (subscription, mode) => {
				handedOff.push({ subscription, mode });
			},
			declarer: new Declarer(store),
			admit: async (subscription) => {
				admitted.push(subscription);
			},
			end: (end) => {
				ended.push(end);
			},
			refuse: (subscription, cause) => {
				refused.push({ subscription, cause });
			},
			failed: (subscription, cause) => {
				failed.push({ subscription, cause });
			},
			drifted: (observed) => {
				drift.push(...observed);
			},
			delayMs,
		});
	}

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
		wait.start([charge], "create");
		await ownerDeclaresTopic();

		await periodPasses();

		expect(admitted).toEqual([charge]);
	});

	it("waits the delay its failed settles call for before each settle", async () => {
		wait = waiting((failedSettles) => [1_000, 5_000][failedSettles]);
		wait.start([charge], "create");
		clock.advance(1_000);
		await nextTurn();
		await ownerDeclaresTopic();

		clock.advance(4_999);
		await nextTurn();
		const early = [...admitted];
		clock.advance(1);
		await nextTurn();

		expect({ early, admitted }).toEqual({ early: [], admitted: [charge] });
	});

	it("settles a verifying start without writing the subscription's entry", async () => {
		wait.start([charge], "verify");
		await ownerDeclaresTopic();

		await periodPasses();

		expect({
			admitted,
			entry: server.subscriptionEntry({
				topic: "orders",
				namespace: "billing",
				name: "charge",
			}),
		}).toEqual({ admitted: [], entry: undefined });
	});

	describe("when the server refuses the subscription's position", () => {
		it("hands the subscription over to the wait for positions", async () => {
			const refresh = new Subscription({
				topic,
				namespace: "billing",
				name: "refresh-cache",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Broadcast,
			});
			wait.start([refresh], "create");
			await ownerDeclaresTopic();
			server.failPositionCreatesWith(new TopologyWriteRefusedError("memory"));

			await periodPasses();

			expect({ handedOff, pending: clock.pendingTimers }).toEqual({
				handedOff: [{ subscription: refresh, mode: "create" }],
				pending: 0,
			});
		});
	});

	describe("when the entry a re-read finds records other settings", () => {
		beforeEach(async () => {
			wait.start([charge], "create");
			await ownerDeclaresTopic([billing("charge", "new", 3)]);

			await periodPasses();
		});

		it("reports the difference as drift", () => {
			expect(drift).toEqual([
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "maxAttempts",
					declared: 1,
					actual: 3,
				},
			]);
		});

		it("admits the subscription", () => {
			expect(admitted).toEqual([charge]);
		});
	});

	describe("when a re-read finds the subscription's position deleted", () => {
		it("ends it as lost instead of admitting it", async () => {
			await ownerDeclaresTopic([charge]);
			server.deletePosition(charge);
			wait.start([charge], "create");

			await periodPasses();

			expect({ admitted, ended }).toEqual({
				admitted: [],
				ended: [{ subscription: charge, reason: "lost", lost: ["messages"] }],
			});
		});
	});

	describe("when a re-read fails", () => {
		const reset = new Error("connection reset");

		beforeEach(async () => {
			wait.start([charge], "create");
			await ownerDeclaresTopic();
			store.failNextRead(reset);

			await periodPasses();
		});

		it("hands over the subscription and the error", () => {
			expect(failed).toEqual([{ subscription: charge, cause: reset }]);
		});

		it("re-reads again the next period", async () => {
			await periodPasses();

			expect(admitted).toEqual([charge]);
		});
	});

	describe("when the broker refuses a re-read for permission", () => {
		it("refuses the subscription instead of waiting on", async () => {
			const refusal = new TopologyReadRefusedError("permission");
			wait.start([charge], "create");
			store.failNextRead(refusal);

			await periodPasses();
			await periodPasses();

			expect({ refused, failed, pending: clock.pendingTimers }).toEqual({
				refused: [{ subscription: charge, cause: refusal }],
				failed: [],
				pending: 0,
			});
		});
	});

	describe("when a re-read refuses the subscription's declaration", () => {
		it("refuses it instead of admitting it", async () => {
			const archive = billing("archive", "retained");
			wait.start([archive], "create");
			await ownerDeclaresTopic();

			await periodPasses();

			expect({ admitted, refused }).toEqual({
				admitted: [],
				refused: [
					{
						subscription: archive,
						cause: expect.objectContaining({
							constructor: InvalidDeclarationError,
							field: "from",
						}),
					},
				],
			});
		});
	});

	describe("when the re-read of one subscription fails", () => {
		it("admits the others the same period", async () => {
			const refund = billing("refund");
			wait.start([charge, refund], "create");
			await ownerDeclaresTopic();
			store.failNextRead(new Error("connection reset"));

			await periodPasses();

			expect(admitted).toEqual([refund]);
		});
	});

	describe("when a waiting subscription ended for another cause", () => {
		it("drops it without settling it again", async () => {
			wait.start([charge], "create");
			await ownerDeclaresTopic();
			endedElsewhere.add(charge);

			await periodPasses();

			expect({
				admitted,
				position: server.inspectPosition(charge).kind,
				pending: clock.pendingTimers,
			}).toEqual({ admitted: [], position: "absent", pending: 0 });
		});
	});

	describe("when stopped", () => {
		it("leaves no re-read pending", () => {
			wait.start([charge], "create");

			wait.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("schedules nothing for a subscription handed over after it stopped", () => {
			wait.stop();

			wait.start([charge], "create");

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no re-read of an earlier start pending", () => {
			wait.start([charge], "create");
			wait.start([billing("refund")], "create");

			wait.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("ends at once under an aborted signal when no re-read is in flight", async () => {
			wait.stop();

			expect(
				await wait.drained(AbortSignal.abort(new Error("stop deadline"))),
			).toBeUndefined();
		});
	});

	describe("when stopped during a re-read", () => {
		it("schedules no further re-read", async () => {
			wait.start([charge], "create");
			store.hold();
			clock.advance(60_000);

			wait.stop();
			store.release();
			await nextTurn();

			expect(clock.pendingTimers).toBe(0);
		});

		it("settles none of the batch it had not reached", async () => {
			const refund = billing("refund");
			wait.start([charge, refund], "create");
			await ownerDeclaresTopic();
			store.hold();
			clock.advance(60_000);

			wait.stop();
			store.release();
			await nextTurn();

			expect({
				charge: server.inspectPosition(charge).kind,
				refund: server.inspectPosition(refund).kind,
			}).toEqual({ charge: "present", refund: "absent" });
		});

		it("reports no failure of the re-read its stop left behind", async () => {
			wait.start([charge], "create");
			store.hold();
			clock.advance(60_000);
			store.failNextRead(new Error("connection closed"));

			wait.stop();
			store.release();
			await nextTurn();

			expect(failed).toEqual([]);
		});

		it("ends its stop once the re-read in flight has admitted the subscription", async () => {
			wait.start([charge], "create");
			await ownerDeclaresTopic();
			store.hold();
			clock.advance(60_000);

			wait.stop();
			const drained = wait.drained(new AbortController().signal);
			const admittedAtStop = [...admitted];
			store.release();
			await drained;

			expect({ admittedAtStop, admitted }).toEqual({
				admittedAtStop: [],
				admitted: [charge],
			});
		});

		it("rejects with its signal's reason once the signal aborts while the re-read is in flight", async () => {
			wait.start([charge], "create");
			await ownerDeclaresTopic();
			store.hold();
			clock.advance(60_000);
			const deadline = new AbortController();
			const exceeded = new Error("stop deadline");

			wait.stop();
			const drained = rejectionOf(wait.drained(deadline.signal));
			deadline.abort(exceeded);

			expect(await drained).toBe(exceeded);
		});
	});
});
