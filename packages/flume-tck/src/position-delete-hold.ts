import { Broker, SubscriptionAddress } from "@joaofnds/flume";
import { Collector } from "./collector";
import { HeldPositionDeletes } from "./held-position-deletes";
import { TopologyAlteredBroker } from "./topology-altered-broker";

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
