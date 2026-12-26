import { PositionResource, Subscription } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsTheDeclaredLease extends TopologyStoreDecorator {
	override async inspectPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const resource = await this.inner.inspectPosition(subscription);
		if (resource.kind === "absent") return resource;

		return { ...resource, leaseMs: subscription.leaseMs };
	}
}
