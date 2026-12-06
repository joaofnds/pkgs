import { Broker, SubscriptionAddress } from "@joaofnds/flume";
import { Collector } from "./collector";
import { HeldPositionDeletes } from "./held-position-deletes";
import { TopologyAlteredBroker } from "./topology-altered-broker";

/**
 * Holds back every position delete of one instance until `release()`, the
 * way a sweep that read a retired entry can reach its delete late, and
 * records the name of each subscription whose delete it holds.
 */
export class PositionDeleteHold {
	private readonly released = Promise.withResolvers<void>();

	constructor(readonly held: Collector<string>) {}

	release(): void {
		this.released.resolve();
	}

	broker(inner: Broker): Broker {
		return new TopologyAlteredBroker(
			inner,
			(store) =>
				new HeldPositionDeletes(store, (subscription) =>
					this.holding(subscription),
				),
		);
	}

	private async holding(subscription: SubscriptionAddress): Promise<void> {
		this.held.add(subscription.name);
		await this.released.promise;
	}
}
