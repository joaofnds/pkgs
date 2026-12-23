import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RetryPolicy } from "@joaofnds/flume";
import {
	DEFAULT_LEASE_MS,
	FakeClock,
	FakeServer,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LedgerInstance } from "../src/ledger-instance";
import { overridingSettlements } from "../src/overriding-settlements";
import { rejectionOf } from "../src/rejection-of";
import { tappedBroker } from "../src/tapped-broker";
import { AckOnReceiptBroker } from "./ack-on-receipt-broker";
import { anError } from "./an-error";
import { CallbackHandler } from "./callback-handler";
import { ChargedOrder, ORDER } from "./charged-order";
import { committed } from "./committed";
import { DecliningHandler } from "./declining-handler";
import { deliverPublished } from "./deliver-published";
import { GatedHandler } from "./gated-handler";
import { FakeLedgerInstance, LedgerHarness, ORDERS } from "./ledger-harness";
import { microtasksDrained } from "./microtasks-drained";
import { missingAt } from "./missing-at";
import { parked } from "./parked";
import { parkedPayload } from "./parked-payload";
import { route } from "./route";

const STOP_CUTOFF_MS = 29_000;
const CHARGE = "charge";
const CHARGE_LABEL = '"charge" on "orders" in "ns"';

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

	describe("across a consumer restart", () => {
		let charge: LedgerDestination;
		let handler: RecordingHandler;

		beforeEach(async () => {
			handler = new RecordingHandler();

			const first = harness.instance();

			charge = first.subscribe({ topic: ORDERS, name: CHARGE }, { handler });
			await harness.start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
			await first.broker.idle();
			await first.flume.stop();

			const successor = harness.instance();

			successor.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(successor);
			ledger.observe(committed(charge));
			ledger.observe(committed(charge));
		});

		it("hands the handler the ledger's synthetic payload", () => {
			expect(handler.payloads()).toEqual([
				{ ledgerTopic: ORDERS, ledgerKey: ORDER },
			]);
		});

		it("verifies an effect committed before the restart", async () => {
			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("counts a reread effect once", () => {
			expect(ledger.counts(charge, ORDER).effects).toBe(1);
		});
	});

	describe("when a consumer stops mid-delivery", () => {
		let handler: GatedHandler;
		let first: FakeLedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			handler = new GatedHandler(new Error("interrupted"));

			first = harness.instance();
			first.subscribe({ topic: ORDERS, name: CHARGE }, { handler });
			await harness.start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
			await handler.entered;
			await ledger.duringFault({}, async () => {
				const stopping = first.flume.stop();

				clock.advance(STOP_CUTOFF_MS);
				await stopping;
			});

			const successor = harness.instance();
			const observed = Promise.withResolvers<void>();

			charge = successor.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: new CallbackHandler(async () => {
						ledger.observe(committed(charge));
						observed.resolve();
					}),
				},
			);
			await harness.start(successor);
			await observed.promise;
		});

		afterEach(async () => {
			handler.release();
			await first.broker.idle();
		});

		it("keeps the publish confirmed when the event is delivered again", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("confirmed");
		});

		it("verifies the successor's receipt", async () => {
			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("counts both deliveries and one effect", () => {
			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 2,
				effects: 1,
				parking: 0,
			});
		});
	});

	describe("under a declared fault", () => {
		let charge: LedgerDestination;

		beforeEach(async () => {
			const app = harness.instance();

			charge = app.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					retry: new RetryPolicy({ maxAttempts: 1 }),
				},
			);
			await harness.start(app);
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, async () => {
				await app.emit({ topic: ORDERS, key: ORDER });
				await microtasksDrained();
			});
			clock.advance(DEFAULT_LEASE_MS);
			await microtasksDrained();
			clock.advance(DEFAULT_LEASE_MS);
			await microtasksDrained();
		});

		it("parks the ledger's synthetic payload", () => {
			expect(parkedPayload(server, route())).toEqual({
				ledgerTopic: ORDERS,
				ledgerKey: ORDER,
			});
		});

		it("counts the event lost until its parked records are observed", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("accepts two parked records for one event", async () => {
			ledger.observe(parked(charge));

			ledger.observe(parked(charge, "parked-2"));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("counts the handled delivery, the redelivery its park settled and both parked records", () => {
			ledger.observe(parked(charge));

			ledger.observe(parked(charge, "parked-2"));

			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 2,
				effects: 0,
				parking: 2,
			});
		});

		it("still reports distinct committed effects", async () => {
			ledger.observe(committed(charge));

			ledger.observe(committed(charge, ORDER, "commit-2"));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "multiple-effects",
				}),
			);
		});
	});

	describe("when an event comes again", () => {
		let order: ChargedOrder;

		beforeEach(async () => {
			order = await ChargedOrder.start(harness);
		});

		it("reports a repeat of a delivery the broker settled before the fault", async () => {
			await order.emit();
			await ledger.duringFault({}, async () => {});

			await order.deliverAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				order.repeat,
			);
		});

		it("accepts a repeat of an event whose settlement at that destination the broker lost in the fault", async () => {
			await order.emit();
			await ledger.duringFault(
				{
					holdsSettled: ({ subscription }, key) =>
						subscription !== CHARGE || key !== ORDER,
				},
				async () => {},
			);

			await order.deliverAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery parked before the fault", async () => {
			await order.app.flume.stop();
			const parking = harness.instance();
			const charge = parking.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: new DecliningHandler(),
				},
			);
			await harness.start(parking);
			await parking.emit({ topic: ORDERS, key: ORDER });
			await parking.broker.idle();
			await ledger.duringFault({}, async () => {});

			await deliverPublished(parking.broker);

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "repeated-delivery",
				}),
			);
		});

		it("accepts one repeat of a delivery unsettled as the fault began", async () => {
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));
			await order.emit();
			await ledger.duringFault({}, async () => {});

			await order.deliverAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery unsettled as the fault began that the broker settled while it ran", async () => {
			await order.app.flume.stop();
			const handler = new GatedHandler();
			const holding = harness.instance();
			const charge = holding.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{ handler },
			);
			await harness.start(holding);
			await holding.emit({ topic: ORDERS, key: ORDER });
			await handler.entered;
			await ledger.duringFault({}, async () => {
				handler.release();
				await holding.broker.idle();
			});
			ledger.observe(committed(charge));

			await deliverPublished(holding.broker);

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery whose park found it fenced", async () => {
			await order.app.flume.stop();
			const fenced = harness.instance({
				wrap: (inner) =>
					tappedBroker(inner, {
						delivered: (_sub, message) =>
							overridingSettlements(message, { park: async () => "fenced" }),
					}),
			});
			const charge = fenced.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: new DecliningHandler(),
				},
			);
			await harness.start(fenced);
			await fenced.emit({ topic: ORDERS, key: ORDER });
			await fenced.broker.idle();
			await ledger.duringFault({}, async () => {});
			ledger.observe(parked(charge));

			await deliverPublished(fenced.broker);

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery whose settlement went unconfirmed when the broker holds the event settled", async () => {
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));
			await order.emit();
			await ledger.duringFault({ holdsSettled: () => true }, async () => {});

			await order.deliverAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				order.repeat,
			);
		});

		it("accepts one repeat after each of two faults that lost its settlement", async () => {
			await order.emit();
			await ledger.duringFault({ holdsSettled: () => false }, async () => {});
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));
			await order.deliverAgain();
			await ledger.duringFault({}, async () => {});

			await order.deliverAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery made and settled while the fault ran", async () => {
			await ledger.duringFault({}, () => order.emit());

			await order.deliverAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				order.repeat,
			);
		});

		it("accepts each repeat made while the fault runs of a delivery left unsettled", async () => {
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));

			await ledger.duringFault({}, async () => {
				await order.emit();
				await order.deliverAgain();
				await order.deliverAgain();
			});

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery left unsettled as the fault ended", async () => {
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, () => order.emit());

			await order.deliverAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a second repeat once the fault is over, though none was settled", async () => {
			order.app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, () => order.emit());
			await order.deliverAgain();

			await order.deliverAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				order.repeat,
			);
		});

		it("reports it once the fault has failed the run it covers", async () => {
			await rejectionOf(
				ledger.duringFault({}, async () => {
					throw new Error("the server never came back");
				}),
			);
			await order.emit();

			await order.deliverAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				order.repeat,
			);
		});
	});

	describe("on a broker that acknowledges each delivery on receipt", () => {
		let handler: GatedHandler;
		let first: LedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			handler = new GatedHandler();
			first = harness.instance({
				wrap: (inner) => new AckOnReceiptBroker(inner),
			});
			charge = first.subscribe({ topic: ORDERS, name: CHARGE }, { handler });
			await harness.start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
		});

		afterEach(() => {
			handler.release();
		});

		describe("when the consumer stops holding a delivery", () => {
			beforeEach(async () => {
				await handler.entered;

				const stopping = first.flume.stop();

				clock.advance(STOP_CUTOFF_MS);
				await stopping;

				const successor = harness.instance();

				successor.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(successor);
			});

			it("names the record lost at the stop cut point", async () => {
				const verifying = ledger.verify({ within: 30 });

				clock.advance(30);

				expect(await rejectionOf(verifying)).toEqual(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});

			it("counts the one delivery the stopped consumer took", () => {
				expect(ledger.counts(charge, ORDER)).toEqual({
					deliveries: 1,
					effects: 0,
					parking: 0,
				});
			});
		});
	});
});
