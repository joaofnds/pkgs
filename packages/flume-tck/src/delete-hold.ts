import { Broker } from "@joaofnds/flume/adapter";

import { Collector } from "./collector";
import { HeldDeletes } from "./held-deletes";
import { TopologyAlteredBroker } from "./topology-altered-broker";

export class DeleteHold {
	private readonly released = Promise.withResolvers<void>();

	constructor(readonly held: Collector<string>) {}

	release(): void {
		this.released.resolve();
	}

	broker(inner: Broker): Broker {
		return new TopologyAlteredBroker(
			inner,
			(store) => new HeldDeletes(store, (name) => this.holding(name)),
		);
	}

	private async holding(name: string): Promise<void> {
		this.held.add(name);
		await this.released.promise;
	}
}
