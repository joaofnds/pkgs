import { Subscription } from "../domain/subscription";
import { TopologyStore } from "../ports/topology-store";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { foundOrCreated } from "./found-or-created";
import { PositionReading, PositionSource } from "./position-source";

export class InstancePositionSource implements PositionSource {
	constructor(private readonly store: TopologyStore) {}

	recorded(subscription: Subscription): Promise<PositionReading> {
		return this.unrecorded(subscription);
	}

	async unrecorded(subscription: Subscription): Promise<PositionReading> {
		try {
			return await foundOrCreated(this.store, subscription, "new");
		} catch (cause) {
			if (cause instanceof TopologyWriteRefusedError && cause.clearsByItself) {
				return { kind: "position-refused", cause };
			}

			throw cause;
		}
	}
}
