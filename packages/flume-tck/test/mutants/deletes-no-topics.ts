import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class DeletesNoTopics extends TopologyStoreDecorator {
	override async deleteTopic(): Promise<void> {}
}
