import { Subscription } from "../domain/subscription";
import { TopologyStore } from "../ports/topology-store";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { waiting } from "./entry-outcome";
import { foundOrCreated } from "./found-or-created";
import { PositionReading, PositionSource } from "./position-source";
import { positionRefused } from "./subscription-wait";

export class InstancePositionSource implements PositionSource {
	constructor(private readonly store: TopologyStore) {}

	provideForRecorded(subscription: Subscription): Promise<PositionReading> {
		return this.provideForNew(subscription);
	}

	async provideForNew(subscription: Subscription): Promise<PositionReading> {
		try {
			return await foundOrCreated(this.store, subscription, "new");
		} catch (cause) {
			if (cause instanceof TopologyWriteRefusedError && cause.clearsByItself) {
				return waiting(positionRefused(cause));
			}

			throw cause;
		}
	}
}
