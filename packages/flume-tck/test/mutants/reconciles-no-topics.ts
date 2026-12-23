import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReconcilesNoTopics extends TopologyStoreDecorator {
	override async reconcileTopic(): Promise<void> {}
}
