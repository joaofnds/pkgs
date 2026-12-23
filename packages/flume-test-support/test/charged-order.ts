import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { anError } from "./an-error";
import { committed } from "./committed";
import { deliverPublished } from "./deliver-published";
import { FakeLedgerInstance, LedgerHarness, ORDERS } from "./ledger-harness";
import { microtasksDrained } from "./microtasks-drained";

export const ORDER = "order-1";

export class ChargedOrder {
	private constructor(
		private readonly ledger: DeliveryLedger,
		readonly app: FakeLedgerInstance,
		readonly charge: LedgerDestination,
	) {}

	static async start(harness: LedgerHarness): Promise<ChargedOrder> {
		const app = harness.instance();
		const charge = app.subscribe({ topic: ORDERS, name: "charge" });

		await harness.start(app);

		return new ChargedOrder(harness.ledger, app, charge);
	}

	async emit(): Promise<void> {
		await this.app.emit({ topic: ORDERS, key: ORDER });
		await microtasksDrained();
		this.ledger.observe(committed(this.charge));
	}

	async deliverAgain(): Promise<void> {
		void deliverPublished(this.app.broker);
		await microtasksDrained();
	}

	get repeat(): LedgerEvidenceError {
		return anError(LedgerEvidenceError, {
			destination: this.charge,
			key: ORDER,
			problem: "repeated-delivery",
		});
	}
}
