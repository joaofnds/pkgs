import { BrokerResource, PositionResource } from "../ports/topology-store";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class StaleTopologyStore extends FakeTopologyStore {
	override async inspectTopic(): Promise<BrokerResource> {
		return { kind: "absent" };
	}

	override async inspectPosition(): Promise<PositionResource> {
		return { kind: "absent", lost: ["messages"] };
	}
}
