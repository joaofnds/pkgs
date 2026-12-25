import { ParkedEntry, StoredEntry } from "../adapter";
import { EventId, Topic } from "../index";
import { consumerTerms } from "../testing/consumer-terms";
import { FakeBroker } from "../testing/fake-broker";
import { ordersSubscription } from "./orders-subscription";
import { windowSweep } from "./window-sweep";

const CHARGE = ordersSubscription("charge");
const ORDERS = new Topic("orders");
const UNBOUNDED = new AbortController().signal;

export class BrokerCalls {
	constructor(private readonly broker: FakeBroker) {}

	readTime(): Promise<number> {
		return this.broker.topology.serverTime();
	}

	readLength(): Promise<number> {
		return this.broker.topology.topicLength(ORDERS);
	}

	readEntry(): Promise<StoredEntry> {
		return this.broker.topology.readEntry({ kind: "topic", topic: ORDERS });
	}

	sweep(): Promise<void> {
		return this.broker.retention.sweep(windowSweep(ORDERS, 0));
	}

	listParked(): Promise<readonly ParkedEntry[]> {
		return this.broker.parking.list(CHARGE, { limit: 1 }, UNBOUNDED);
	}

	async prepare(): Promise<void> {
		await this.broker.prepare(
			CHARGE,
			consumerTerms(CHARGE),
			async () => {},
			UNBOUNDED,
		);
	}

	publish(): Promise<void> {
		return this.broker.publish(
			ORDERS,
			Uint8Array.of(1),
			new EventId({ producer: "billing", value: "order-42" }),
		);
	}
}
