import { PositionResource, Subscription, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class DeclaredLeaseStore extends TopologyStoreDecorator {
	override async inspectPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const resource = await this.inner.inspectPosition(subscription);
		if (resource.kind === "absent") return resource;

		return { ...resource, leaseMs: subscription.leaseMs };
	}
}

export class ReportsTheDeclaredLease extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new DeclaredLeaseStore(this.inner.topology);
	}
}
