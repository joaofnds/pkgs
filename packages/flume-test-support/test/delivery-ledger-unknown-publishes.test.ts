import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PublishUnknownError } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostEventsError } from "../src/lost-events-error";
import { nextTurn } from "../src/next-turn";
import { rejectionOf } from "../src/rejection-of";
import { anError } from "./an-error";
import { committed } from "./committed";
import { emitPastDeadline } from "./emit-past-deadline";
import { ForgettingBroker } from "./forgetting-broker";
import { HeldStoredEvents, StoredEventsHold } from "./held-stored-events";
import { landHeldPublish } from "./land-held-publish";
import {
	FakeLedgerInstance,
	LedgerHarness,
	ORDER,
	ORDERS,
	REFUNDS,
} from "./ledger-harness";
import { microtasksPassed } from "./microtasks-passed";
import { missingAt } from "./missing-at";
import { RefusingBroker } from "./refusing-broker";
import { ReplyLosingBroker } from "./reply-losing-broker";
import { ServerStoredEvents } from "./server-stored-events";
import { StoringReplyLosingBroker } from "./storing-reply-losing-broker";
import { StubStoredEvents } from "./stub-stored-events";

const CHARGE = "charge";
const CHARGE_LABEL = '"charge" on "orders" in "ns"';
const AUDIT_LABEL = '"audit" on "orders" in "ns"';

describe(DeliveryLedger, () => {
	let harness: LedgerHarness;
	let ledger: DeliveryLedger;
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		harness = new LedgerHarness();
		({ ledger, clock, server } = harness);
	});

	afterEach(() => harness.stop());

	describe("when the broker read of an unknown publish fails", () => {
		const unread = new Error("broker unreachable");
		let emitted: Promise<void>;

		beforeEach(async () => {
			const storedEvents = new StubStoredEvents();

			storedEvents.failReadsWith(unread);
			harness = new LedgerHarness({ clock, server, storedEvents });
			ledger = harness.ledger;

			const app = harness.instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishUnknownError("deadline", eventId),
					),
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await Promise.allSettled([emitted]);
		});

		it("records the outcome as unknown", () => {
			expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe(
				"unknown",
			);
		});

		it("rejects with the publish failure and the read's", async () => {
			const failure = await rejectionOf(emitted);

			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure).toMatchObject({
				cause: anError(PublishUnknownError, { reason: "deadline" }),
				errors: [anError(PublishUnknownError, { reason: "deadline" }), unread],
			});
		});
	});

	describe("while the broker read of an unknown publish is in flight", () => {
		let read: StoredEventsHold;
		let emitted: Promise<void>;

		beforeEach(async () => {
			const storedEvents = new HeldStoredEvents(new ServerStoredEvents(server));

			read = storedEvents.hold();
			harness = new LedgerHarness({ clock, server, storedEvents });
			ledger = harness.ledger;

			const app = harness.instance({
				wrap: (inner) =>
					new StoringReplyLosingBroker(
						inner,
						server,
						new Error("lost publish reply"),
					),
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await read.reading;
		});

		afterEach(async () => {
			read.release();
			await Promise.allSettled([emitted]);
		});

		it("counts the event as lost", async () => {
			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});
	});

	describe("when an unknown publish reaches its subscribers", () => {
		const lostReply = new Error("lost publish reply");
		let audit: LedgerDestination;
		let emitted: Promise<void>;

		beforeEach(async () => {
			const app = harness.instance({
				wrap: (inner) => new ReplyLosingBroker(inner, lostReply),
			});
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });

			audit = app.subscribe({ topic: ORDERS, name: "audit" });
			await harness.start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await Promise.allSettled([emitted]);
			await app.broker.idle();
			ledger.observe(committed(charge));
		});

		it("rejects the emit as an unknown outcome", async () => {
			expect(await rejectionOf(emitted)).toEqual(
				expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "unclassified",
					cause: lostReply,
				}),
			);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("verifies once every subscriber's effect is observed", async () => {
			ledger.observe(committed(audit));

			expect(await ledger.verifyNow()).toBeUndefined();
		});

		it("records the publish as found once a broker read finds its event", () => {
			expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when an unknown publish is stored and then lost", () => {
		beforeEach(async () => {
			const app = harness.instance({
				wrap: (inner) =>
					new StoringReplyLosingBroker(
						inner,
						server,
						new Error("lost publish reply"),
					),
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await harness.start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
		});

		it("names every subscriber the stored event never reached", async () => {
			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[CHARGE_LABEL, [ORDER]],
						[AUDIT_LABEL, [ORDER]],
					]),
				}),
			);
		});
	});

	describe("when an unknown publish reached its subscribers and the broker holds it no longer", () => {
		let app: FakeLedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			harness = new LedgerHarness({
				clock,
				server,
				storedEvents: new StubStoredEvents(),
			});
			ledger = harness.ledger;
			app = harness.instance({
				wrap: (inner) =>
					new ReplyLosingBroker(inner, new Error("lost publish reply")),
			});
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await harness.start(app);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
			await app.broker.idle();

			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		describe("when a fault could lose the event", () => {
			it("expects no evidence from the other subscriber", async () => {
				await ledger.duringFault({ losesUnconfirmed: true }, async () => {
					await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
				});
				await app.broker.idle();

				ledger.observe(committed(charge));

				expect(await ledger.verifyNow()).toBeUndefined();
			});
		});

		describe("when a fault that began before the emit settled could lose the event", () => {
			it("expects no evidence from the other subscriber", async () => {
				const emitting = app.emit({ topic: ORDERS, key: ORDER });
				await ledger.duringFault({ losesUnconfirmed: true }, async () => {
					await rejectionOf(emitting);
				});
				await app.broker.idle();

				ledger.observe(committed(charge));

				expect(await ledger.verifyNow()).toBeUndefined();
			});
		});

		describe("when the fault that began before the emit settled loses nothing", () => {
			it("names the subscriber whose effect is unobserved", async () => {
				const emitting = app.emit({ topic: ORDERS, key: ORDER });
				await ledger.duringFault({}, async () => {
					await rejectionOf(emitting);
				});
				await app.broker.idle();

				ledger.observe(committed(charge));

				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					missingAt(AUDIT_LABEL, [ORDER]),
				);
			});
		});

		describe("when the emit started in a fault that loses nothing", () => {
			it("names the subscriber whose effect is unobserved", async () => {
				await ledger.duringFault({}, async () => {
					await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
				});
				await app.broker.idle();

				ledger.observe(committed(charge));

				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					missingAt(AUDIT_LABEL, [ORDER]),
				);
			});
		});

		describe("when the emit started after the fault that could lose it", () => {
			it("names the subscriber whose effect is unobserved", async () => {
				await ledger.duringFault({ losesUnconfirmed: true }, async () => {});
				await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
				await app.broker.idle();

				ledger.observe(committed(charge));

				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					missingAt(AUDIT_LABEL, [ORDER]),
				);
			});
		});
	});

	describe("when an unknown publish lands while the broker read runs", () => {
		it.each([{ losesUnconfirmed: false }, { losesUnconfirmed: true }])(
			"records the publish as found, under a fault with %o",
			async (fault) => {
				const storedEvents = new HeldStoredEvents(
					new ServerStoredEvents(server),
				);
				const read = storedEvents.hold();
				harness = new LedgerHarness({ clock, server, storedEvents });
				ledger = harness.ledger;
				const app = harness.instance();
				app.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(app);
				const emitted = await ledger.duringFault(fault, () =>
					emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
				);
				await read.reading;
				await landHeldPublish(app.broker);
				read.release();

				await rejectionOf(emitted.settled);

				expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe(
					"found",
				);
			},
		);
	});

	describe("when an unknown publish lands as a broker read answers that it found nothing", () => {
		it.each([0, 1, 2, 3, 4, 5, 6])(
			"records the publish as found, %i microtasks after the answer",
			async (microtasks) => {
				const storedEvents = new HeldStoredEvents(
					new ServerStoredEvents(server),
				);
				const read = storedEvents.hold();
				harness = new LedgerHarness({ clock, server, storedEvents });
				ledger = harness.ledger;
				const app = harness.instance();
				app.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(app);
				const emitted = await emitPastDeadline(
					app,
					{ topic: ORDERS, key: ORDER },
					clock,
				);
				await read.reading;

				read.release();
				await microtasksPassed(microtasks);
				await landHeldPublish(app.broker);
				await rejectionOf(emitted.settled);

				expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe(
					"found",
				);
			},
		);
	});

	describe("when an unknown publish lands after a broker read that found nothing", () => {
		let app: FakeLedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			app = harness.instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await harness.start(app);

			const emitted = await emitPastDeadline(
				app,
				{ topic: ORDERS, key: ORDER },
				clock,
			);

			await rejectionOf(emitted.settled);
			await landHeldPublish(app.broker);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("records the publish as found", () => {
			expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when the broker lost a confirmed publish no subscription received", () => {
		it("still counts the event as lost at the deadline", async () => {
			const app = harness.instance({
				wrap: (inner) => new ForgettingBroker(inner),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });
			const verifying = ledger.verify({ within: 50 });
			await nextTurn();

			clock.advance(50);

			expect(await rejectionOf(verifying)).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});
	});

	describe("when a broker read found nothing of an unknown publish no subscription received", () => {
		let storedEvents: StubStoredEvents;
		let charge: LedgerDestination;

		beforeEach(async () => {
			storedEvents = new StubStoredEvents();
			harness = new LedgerHarness({ clock, server, storedEvents });
			ledger = harness.ledger;

			const app = harness.instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishUnknownError("deadline", eventId),
					),
			});

			app.subscribe({ topic: REFUNDS, name: "refund" });
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await harness.start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
		});

		it("names every subscriber the event never reached once the verification finds it stored", async () => {
			storedEvents.findEveryEvent();
			const verifying = ledger.verify({ within: 50 });
			await nextTurn();

			clock.advance(50);

			expect(await rejectionOf(verifying)).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[CHARGE_LABEL, [ORDER]],
						[AUDIT_LABEL, [ORDER]],
					]),
				}),
			);
		});

		describe("when the verification finds nothing either", () => {
			it("expects no evidence for the event", async () => {
				expect(await ledger.verify({ within: 50 })).toBeUndefined();
			});
		});

		describe("when it cannot read the broker again", () => {
			it("fails the verification", async () => {
				const unread = new Error("broker unreachable");
				storedEvents.failReadsWith(unread);

				expect(await rejectionOf(ledger.verify({ within: 50 }))).toEqual(
					anError(LedgerEvidenceError, {
						destination: charge,
						key: ORDER,
						problem: "unsettled-outcome",
						cause: unread,
					}),
				);
			});
		});
	});

	describe("when an unknown publish a fault could lose lands after a broker read that found nothing", () => {
		let storedEvents: HeldStoredEvents;
		let app: FakeLedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			storedEvents = new HeldStoredEvents(new ServerStoredEvents(server));
			harness = new LedgerHarness({ clock, server, storedEvents });
			ledger = harness.ledger;
			app = harness.instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);

			const emitted = await ledger.duringFault({ losesUnconfirmed: true }, () =>
				emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
			);

			await rejectionOf(emitted.settled);
		});

		it("counts the event as lost until the broker is read again", async () => {
			const read = storedEvents.hold();
			await landHeldPublish(app.broker);

			ledger.observe(committed(charge));

			const failure = await rejectionOf(ledger.verifyNow());
			read.release();

			expect(failure).toEqual(missingAt(CHARGE_LABEL, [ORDER]));
		});

		it("ends a waiting verification once the broker is read again", async () => {
			const read = storedEvents.hold();
			await landHeldPublish(app.broker);
			ledger.observe(committed(charge));
			const verified = ledger.verify({ within: 1_000 });

			read.release();

			expect(await verified).toBeUndefined();
		});

		it("records the publish as found", async () => {
			await landHeldPublish(app.broker);

			expect(ledger.maybeOutcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when the broker read after an unknown publish a fault could lose landed fails", () => {
		it("fails the verification with the read's failure", async () => {
			const unread = new Error("broker unreachable");
			const storedEvents = new StubStoredEvents();
			harness = new LedgerHarness({ clock, server, storedEvents });
			ledger = harness.ledger;
			const app = harness.instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			const emitted = await ledger.duringFault({ losesUnconfirmed: true }, () =>
				emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
			);
			await rejectionOf(emitted.settled);
			storedEvents.failReadsWith(unread);

			await landHeldPublish(app.broker);

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					key: ORDER,
					problem: "unsettled-outcome",
					cause: unread,
				}),
			);
		});
	});
});
