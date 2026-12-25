import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, PublishRefusedError } from "@joaofnds/flume";
import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostEventsError } from "../src/lost-events-error";
import { rejectionOf } from "../src/rejection-of";
import { anError } from "./an-error";
import { BroadcastCopies } from "./broadcast-copies";
import { committed } from "./committed";
import { deliverPublished } from "./deliver-published";
import { deliveringToInstance } from "./delivering-to-instance";
import { LedgerHarness, ORDER, ORDERS, REFUNDS } from "./ledger-harness";
import { missingAt } from "./missing-at";
import { parked } from "./parked";
import { RefusingBroker } from "./refusing-broker";
import { route } from "./route";

const CHARGE = "charge";
const SECOND_ORDER = "order-2";
const CHARGE_LABEL = '"charge" on "orders" in "ns"';

describe(DeliveryLedger, () => {
	let harness: LedgerHarness;
	let ledger: DeliveryLedger;

	beforeEach(() => {
		harness = new LedgerHarness();
		ledger = harness.ledger;
	});

	afterEach(() => harness.stop());

	it("shows the memory use the broker reports in an instance's status", async () => {
		const app = harness.instance();
		app.broker.reportMemory({ usedBytes: 10, maxBytes: 100 });

		await harness.start(app);

		expect(app.flume.status().memory).toEqual({ usedBytes: 10, maxBytes: 100 });
	});

	it("limits a new subscription's entitlement to events after enrollment", async () => {
		const app = harness.instance();
		const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
		await harness.start(app);
		await app.emit({ topic: ORDERS, key: ORDER });
		const audit = harness
			.instance()
			.subscribe({ topic: ORDERS, name: "audit" });
		await app.emit({ topic: ORDERS, key: SECOND_ORDER });

		ledger.observe(committed(charge));
		ledger.observe(committed(charge, { key: SECOND_ORDER }));
		ledger.observe(committed(audit, { key: SECOND_ORDER }));

		expect(await ledger.verifyNow()).toBeUndefined();
	});

	describe("after a delivery is acknowledged", () => {
		let charge: LedgerDestination;

		beforeEach(async () => {
			const app = harness.instance();

			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });
			await app.broker.idle();
		});

		it("verifies once the effect is observed", async () => {
			ledger.observe(committed(charge));

			expect(await ledger.verifyNow()).toBeUndefined();
		});

		it("counts one delivery and one effect", () => {
			ledger.observe(committed(charge));

			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 1,
				effects: 1,
				parking: 0,
			});
		});

		describe("when its effect is not observed", () => {
			it("counts the event lost", async () => {
				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});
		});
	});

	describe("with broadcast instances", () => {
		let copies: BroadcastCopies;

		beforeEach(async () => {
			copies = await BroadcastCopies.start(harness);
			await copies.first.emit({ topic: ORDERS, key: ORDER });
			await copies.first.broker.idle();
			ledger.observe(committed(copies.charge));
			ledger.observe(committed(copies.firstCopy));
		});

		it("verifies once every instance's copy is observed", async () => {
			await copies.deliverSecondCopy();

			ledger.observe(committed(copies.secondCopy));

			expect(await ledger.verifyNow()).toBeUndefined();
		});

		it("counts each instance's delivery separately", async () => {
			await copies.deliverSecondCopy();

			ledger.observe(committed(copies.secondCopy));

			expect([
				ledger.counts(copies.firstCopy, ORDER).deliveries,
				ledger.counts(copies.secondCopy, ORDER).deliveries,
			]).toEqual([1, 1]);
		});

		describe("when one instance's copy is not observed", () => {
			it("names that instance", async () => {
				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					missingAt(
						`"audit" on "orders" in "ns" at instance "${copies.second.flume.instanceId}"`,
						[ORDER],
					),
				);
			});
		});
	});

	describe("when destinations with similar labels miss events", () => {
		it("reports each destination on its own", async () => {
			const app = harness.instance();
			app.flume.topic(`orders.at.instance.${app.flume.instanceId}`);
			app.subscribe({
				topic: `orders.at.instance.${app.flume.instanceId}`,
				name: "audit",
			});
			app.subscribe(
				{ topic: ORDERS, name: "audit" },
				{ delivery: DeliveryMode.Broadcast },
			);
			await harness.start(app);
			await app.emit({
				topic: `orders.at.instance.${app.flume.instanceId}`,
				key: "competing-lost",
			});
			await app.emit({ topic: ORDERS, key: "broadcast-lost" });

			const verifying = ledger.verifyNow();

			expect(await rejectionOf(verifying)).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[
							`"audit" on "orders.at.instance.${app.flume.instanceId}" in "ns"`,
							["competing-lost"],
						],
						[
							`"audit" on "orders" in "ns" at instance "${app.flume.instanceId}"`,
							["broadcast-lost"],
						],
					]),
				}),
			);
		});
	});

	describe("when the evidence contradicts the run", () => {
		it("reports evidence for a refused publish", async () => {
			const app = harness.instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishRefusedError("disconnected", eventId),
					),
			});
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));

			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "evidence-for-failed-publish",
				}),
			);
		});

		it("reports an effect and a parked record outside a declared fault", async () => {
			const app = harness.instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			ledger.observe(committed(charge));
			ledger.observe(parked(charge));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "effect-and-parking",
				}),
			);
		});

		it("reports two parked records outside a declared fault", async () => {
			const app = harness.instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			ledger.observe(parked(charge));
			ledger.observe(parked(charge, "parked-2"));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "multiple-parked-records",
				}),
			);
		});

		it("reports evidence at a destination the key was never published to", async () => {
			const app = harness.instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });

			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "no-entitlement",
				}),
			);
		});

		it("reports a delivery it cannot read, by its record id", async () => {
			const app = harness.instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);

			await app.broker.deliverFresh(route(), {
				id: "record-x",
				body: Uint8Array.of(0),
			});

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: "record-x",
					problem: "unreadable-delivery",
				}),
			);
		});

		it("reports a broadcast delivery labelled with another instance", async () => {
			const app = harness.instance({
				wrap: (inner) => deliveringToInstance("0123456789abcdef", inner),
			});
			const audit = app.subscribe(
				{ topic: ORDERS, name: "audit" },
				{
					delivery: DeliveryMode.Broadcast,
				},
			);
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			await app.broker.idle();

			expect(await rejectionOf(ledger.verifyNow())).toEqual(
				anError(LedgerEvidenceError, {
					destination: audit,
					key: ORDER,
					problem: "foreign-instance",
				}),
			);
		});

		describe("when the wrong topic holds an event with the same key", () => {
			it("reports the delivery as misrouted", async () => {
				const app = harness.instance();
				app.subscribe({ topic: ORDERS, name: CHARGE });
				const notify = app.subscribe({ topic: REFUNDS, name: "notify" });
				await harness.start(app);
				await app.emit({ topic: ORDERS, key: ORDER });
				await app.emit({ topic: REFUNDS, key: ORDER });

				await deliverPublished(app.broker, {
					sub: route({ topic: REFUNDS, name: "notify" }),
					from: ORDERS,
				});

				expect(await rejectionOf(ledger.verifyNow())).toEqual(
					anError(LedgerEvidenceError, {
						destination: notify,
						key: ORDER,
						problem: "misrouted",
					}),
				);
			});
		});
	});
});
