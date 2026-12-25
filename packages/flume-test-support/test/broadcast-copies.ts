import { DeliveryMode } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { LedgerDestination } from "../src/ledger-destination";
import { FakeLedgerInstance, LedgerHarness, ORDERS } from "./ledger-harness";
import { route } from "./route";

export class BroadcastCopies {
	readonly first: FakeLedgerInstance;
	readonly second: FakeLedgerInstance;
	readonly charge: LedgerDestination;
	readonly firstCopy: LedgerDestination;
	readonly secondCopy: LedgerDestination;

	private constructor(harness: LedgerHarness) {
		const audit = { topic: ORDERS, name: "audit" };
		const broadcast = { delivery: DeliveryMode.Broadcast };

		this.first = harness.instance({ on: new FakeServer() });
		this.second = harness.instance({ on: new FakeServer() });
		this.charge = this.first.subscribe({ topic: ORDERS, name: "charge" });
		this.firstCopy = this.first.subscribe(audit, broadcast);
		this.secondCopy = this.second.subscribe(audit, broadcast);
	}

	static async start(harness: LedgerHarness): Promise<BroadcastCopies> {
		const copies = new BroadcastCopies(harness);

		await harness.start(copies.first);
		await harness.start(copies.second);

		return copies;
	}

	async deliverSecondCopy(): Promise<void> {
		const [published] = this.first.broker.publishedTo(ORDERS);

		await this.second.broker.deliverFresh(
			route({
				topic: ORDERS,
				name: "audit",
				delivery: DeliveryMode.Broadcast,
			}),
			{ id: "record-0", body: published.body },
		);
	}
}
