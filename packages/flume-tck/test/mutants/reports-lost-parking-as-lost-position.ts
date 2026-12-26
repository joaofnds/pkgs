import { PositionResource, Subscription } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsLostParkingAsLostPosition extends TopologyStoreDecorator {
	override async inspectPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const resource = await this.inner.inspectPosition(subscription);
		if (resource.kind === "present") return resource;

		return { kind: "absent", lost: ["messages"] };
	}
}
