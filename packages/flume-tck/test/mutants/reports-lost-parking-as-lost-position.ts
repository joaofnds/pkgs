import { PositionResource, Subscription, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class LostParkingAsLostPositionStore extends TopologyStoreDecorator {
	override async inspectPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const resource = await this.inner.inspectPosition(subscription);
		if (resource.kind === "present") return resource;

		return { kind: "absent", lost: ["messages"] };
	}
}

/** Reports a subscription whose parking is gone as one whose position is gone, so the start counts the loss as a gap of its messages. */
export class ReportsLostParkingAsLostPosition extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new LostParkingAsLostPositionStore(this.inner.topology);
	}
}
