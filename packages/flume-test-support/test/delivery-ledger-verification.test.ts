import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { rejectionOf } from "../src/rejection-of";
import { anError } from "./an-error";
import { ORDER } from "./charged-order";
import { committed } from "./committed";
import { deliverPublished } from "./deliver-published";
import { FakeLedgerInstance, LedgerHarness, ORDERS } from "./ledger-harness";
import { missingAt } from "./missing-at";
import { unquietFor } from "./unquiet-for";

const CHARGE = "charge";
const SECOND_ORDER = "order-2";
const CHARGE_LABEL = '"charge" on "orders" in "ns"';

describe(DeliveryLedger, () => {
	let harness: LedgerHarness;
	let ledger: DeliveryLedger;
	let clock: FakeClock;

	beforeEach(() => {
		harness = new LedgerHarness();
		({ ledger, clock } = harness);
	});

	afterEach(() => harness.stop());

	describe("verify", () => {
		it.each([
			["a negative deadline", { within: -1 }],
			["a negative quiet window", { within: 20, quietFor: -1 }],
		])("refuses %s", async (_, bounds) => {
			const verifying = ledger.verify(bounds);

			expect(await rejectionOf(verifying)).toBeInstanceOf(RangeError);
		});

		it("refuses a quiet window that leaves no time to observe completion", async () => {
			const verifying = ledger.verify({ within: 20, quietFor: 20 });

			expect(await rejectionOf(verifying)).toBeInstanceOf(RangeError);
		});

		describe("when an event awaits its effect", () => {
			let app: FakeLedgerInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = harness.instance();
				charge = app.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(app);
				await app.emit({ topic: ORDERS, key: ORDER });
				await app.broker.idle();
			});

			it("resolves as soon as the effect is observed without a quiet window", async () => {
				const verifying = ledger.verify({ within: 50 });

				ledger.observe(committed(charge));

				expect(await verifying).toBeUndefined();
			});

			it("rejects at the deadline naming the missing event", async () => {
				const verifying = ledger.verify({ within: 50 });

				clock.advance(50);

				expect(await rejectionOf(verifying)).toEqual(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});

			describe("when the evidence has not stayed complete for the quiet window", () => {
				it("rejects at the deadline", async () => {
					const verifying = ledger.verify({ within: 60, quietFor: 40 });
					clock.advance(30);
					ledger.observe(committed(charge));

					clock.advance(30);

					expect(await rejectionOf(verifying)).toEqual(unquietFor(40));
				});
			});

			describe("when the quiet window ends exactly at the deadline", () => {
				it("resolves", async () => {
					const verifying = ledger.verify({ within: 60, quietFor: 40 });
					clock.advance(20);
					ledger.observe(committed(charge));

					clock.advance(40);

					expect(await verifying).toBeUndefined();
				});
			});
		});

		describe("when the evidence is complete", () => {
			let app: FakeLedgerInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = harness.instance();
				charge = app.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(app);
				await app.emit({ topic: ORDERS, key: ORDER });
				await app.broker.idle();
				ledger.observe(committed(charge));
			});

			it("resolves once the quiet window elapses", async () => {
				const verifying = ledger.verify({ within: 41, quietFor: 40 });

				clock.advance(41);

				expect(await verifying).toBeUndefined();
			});

			it("rejects a duplicate delivered inside the quiet window before the deadline", async () => {
				const verifying = ledger.verify({ within: 100, quietFor: 40 });

				await deliverPublished(app.broker);
				clock.advance(99);

				expect(await rejectionOf(verifying)).toEqual(
					anError(LedgerEvidenceError, {
						destination: charge,
						key: ORDER,
						problem: "repeated-delivery",
					}),
				);
			});

			describe("when a new emission arrives", () => {
				it("restarts the quiet window", async () => {
					const verifying = ledger.verify({ within: 60, quietFor: 40 });
					clock.advance(30);
					await app.emit({ topic: ORDERS, key: SECOND_ORDER });
					await app.broker.idle();
					ledger.observe(committed(charge, SECOND_ORDER));

					clock.advance(30);

					expect(await rejectionOf(verifying)).toEqual(unquietFor(40));
				});
			});
		});
	});
});
