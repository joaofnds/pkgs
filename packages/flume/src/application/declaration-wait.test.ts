import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { chargeEntry } from "../test-support/charge-entry";
import { elapse } from "../test-support/elapse";
import { fakeInstance } from "../test-support/fake-instance";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { nextTurn } from "../test-support/next-turn";
import { ordersOwnedBy } from "../test-support/orders-owned-by";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RecordedWait } from "../test-support/recorded-wait";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { DeclarationWait, SubscriptionRules } from "./declaration-wait";
import { Declarer } from "./declarer";

const ordersDeclaration = ordersOwnedBy("orders", DEFAULT_RETENTION_AGE_MS);
const charge = ordersSubscription("charge");

describe(DeclarationWait, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let store: GatedTopologyStore;
	let owner: Declarer;
	let creating: SubscriptionRules;
	let recorded: RecordedWait;
	let wait: DeclarationWait;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer();
		store = new GatedTopologyStore(server, fakeInstance(clock));
		owner = new Declarer(store);
		creating = owner.rulesToStart("create");
		recorded = new RecordedWait();
		wait = new DeclarationWait({
			...recorded.reports,
			clock,
			keeps: "waiting",
			delayMs: () => DECLARATION_REREAD_PERIOD_MS,
		});
	});

	it("admits a subscription once its topic is declared and a period passes", async () => {
		wait.start([charge], creating);
		await owner.declare(ordersDeclaration);

		await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

		expect({
			admitted: recorded.admitted,
			pending: clock.pendingTimers,
		}).toEqual({ admitted: [charge], pending: 0 });
	});

	it("waits the delay its rereads so far call for before each reread", async () => {
		wait = new DeclarationWait({
			...recorded.reports,
			clock,
			keeps: "waiting",
			delayMs: (rereads) => [1_000, 5_000][rereads],
		});
		wait.start([charge], creating);
		await elapse(clock, 1_000);
		await owner.declare(ordersDeclaration);

		await elapse(clock, 4_999);
		const early = Array.from(recorded.admitted);
		await elapse(clock, 1);

		expect({ early, admitted: recorded.admitted }).toEqual({
			early: [],
			admitted: [charge],
		});
	});

	it("rereads for a verifying start without writing the subscription's entry", async () => {
		wait.start([charge], owner.rulesToStart("verify"));
		await owner.declare(ordersDeclaration);

		await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

		expect({
			admitted: recorded.admitted,
			entry: chargeEntry(server),
		}).toEqual({ admitted: [], entry: undefined });
	});

	describe("when the server refuses the subscription's position", () => {
		it("hands the subscription over to the wait for positions", async () => {
			const refresh = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});
			wait.start([refresh], creating);
			await owner.declare(ordersDeclaration);
			server.failPositionCreatesWith(new TopologyWriteRefusedError("memory"));

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				handedOff: recorded.handedOff,
				pending: clock.pendingTimers,
			}).toEqual({
				handedOff: [{ subscription: refresh, rules: creating }],
				pending: 0,
			});
		});
	});

	describe("when the server denies the credentials the subscription's position", () => {
		it("refuses the subscription", async () => {
			const denied = new TopologyWriteRefusedError("permission");
			const refresh = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});
			wait.start([refresh], creating);
			await owner.declare(ordersDeclaration);
			server.failPositionCreatesWith(denied);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				refused: recorded.refused,
				pending: clock.pendingTimers,
			}).toEqual({
				refused: [{ subscription: refresh, cause: denied }],
				pending: 0,
			});
		});
	});

	describe("when the entry a re-read finds records other settings", () => {
		beforeEach(async () => {
			wait.start([charge], creating);
			await owner.declare({
				...ordersDeclaration,
				subscriptions: [ordersSubscription("charge", { maxAttempts: 3 })],
			});

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
		});

		it("reports the difference as drift", () => {
			expect(recorded.drift).toEqual([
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
			expect(recorded.admitted).toEqual([charge]);
		});
	});

	describe("when a re-read finds the subscription's position deleted", () => {
		it("ends it as lost instead of admitting it", async () => {
			await owner.declare({
				...ordersDeclaration,
				subscriptions: [charge],
			});
			server.deletePosition(charge);
			wait.start([charge], creating);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				admitted: recorded.admitted,
				ended: recorded.ended,
				pending: clock.pendingTimers,
			}).toEqual({
				admitted: [],
				ended: [{ subscription: charge, reason: "lost", lost: ["messages"] }],
				pending: 0,
			});
		});
	});

	describe("when a re-read fails", () => {
		const reset = new Error("connection reset");

		beforeEach(async () => {
			wait.start([charge], creating);
			await owner.declare(ordersDeclaration);
			store.failNextRead(reset);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
		});

		it("hands over the subscription and the error", () => {
			expect(recorded.failed).toEqual([{ subscription: charge, cause: reset }]);
		});

		it("re-reads again the next period", async () => {
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect(recorded.admitted).toEqual([charge]);
		});
	});

	describe("when the broker refuses a re-read for permission", () => {
		it("refuses the subscription instead of waiting on", async () => {
			const refusal = new TopologyReadRefusedError("permission");
			wait.start([charge], creating);
			store.failNextRead(refusal);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				refused: recorded.refused,
				failed: recorded.failed,
				pending: clock.pendingTimers,
			}).toEqual({
				refused: [{ subscription: charge, cause: refusal }],
				failed: [],
				pending: 0,
			});
		});
	});

	describe("when a re-read refuses the subscription's declaration", () => {
		it("refuses it instead of admitting it", async () => {
			const archive = ordersSubscription("archive", { from: "retained" });
			wait.start([archive], creating);
			await owner.declare(ordersDeclaration);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				admitted: recorded.admitted,
				refused: recorded.refused,
			}).toEqual({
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
			const refund = ordersSubscription("refund");
			wait.start([charge, refund], creating);
			await owner.declare(ordersDeclaration);
			store.failNextRead(new Error("connection reset"));

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect(recorded.admitted).toEqual([refund]);
		});
	});

	describe("when a waiting subscription ended for another cause", () => {
		it("drops it without rereading it", async () => {
			wait.start([charge], creating);
			await owner.declare(ordersDeclaration);
			recorded.endedElsewhere.add(charge);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect({
				admitted: recorded.admitted,
				position: server.inspectPosition(charge).kind,
				pending: clock.pendingTimers,
			}).toEqual({ admitted: [], position: "absent", pending: 0 });
		});
	});

	describe("when stopped", () => {
		it("leaves no re-read pending", () => {
			wait.start([charge], creating);

			wait.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("schedules nothing for a subscription handed over after it stopped", () => {
			wait.stop();

			wait.start([charge], creating);

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no re-read of an earlier start pending", () => {
			wait.start([charge], creating);
			wait.start([ordersSubscription("refund")], creating);

			wait.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		describe("when no re-read is in flight", () => {
			it("ends at once under an aborted signal", async () => {
				wait.stop();

				expect(
					await wait.drained(AbortSignal.abort(new Error("stop deadline"))),
				).toBeUndefined();
			});
		});
	});

	describe("when stopped during a re-read", () => {
		it("schedules no further re-read", async () => {
			wait.start([charge], creating);
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);

			wait.stop();
			store.release();
			await nextTurn();

			expect(clock.pendingTimers).toBe(0);
		});

		it("rereads none of the batch it had not reached", async () => {
			const refund = ordersSubscription("refund");
			wait.start([charge, refund], creating);
			await owner.declare(ordersDeclaration);
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);

			wait.stop();
			store.release();
			await nextTurn();

			expect({
				charge: server.inspectPosition(charge).kind,
				refund: server.inspectPosition(refund).kind,
			}).toEqual({ charge: "present", refund: "absent" });
		});

		it("reports no failure of the re-read its stop left behind", async () => {
			wait.start([charge], creating);
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			store.failNextRead(new Error("connection closed"));

			wait.stop();
			store.release();
			await nextTurn();

			expect(recorded.failed).toEqual([]);
		});

		it("ends its stop once the re-read in flight has admitted the subscription", async () => {
			wait.start([charge], creating);
			await owner.declare(ordersDeclaration);
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);

			wait.stop();
			const drained = wait.drained(new AbortController().signal);
			const admittedAtStop = Array.from(recorded.admitted);
			store.release();
			await drained;

			expect({ admittedAtStop, admitted: recorded.admitted }).toEqual({
				admittedAtStop: [],
				admitted: [charge],
			});
		});

		it("rejects with its signal's reason once the signal aborts while the re-read is in flight", async () => {
			wait.start([charge], creating);
			await owner.declare(ordersDeclaration);
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			const deadline = new AbortController();
			const exceeded = new Error("stop deadline");

			wait.stop();
			const drained = rejectionOf(wait.drained(deadline.signal));
			deadline.abort(exceeded);

			expect(await drained).toBe(exceeded);
		});
	});
});
