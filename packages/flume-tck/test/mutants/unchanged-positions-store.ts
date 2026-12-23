import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class UnchangedPositionsStore extends TopologyStoreDecorator {
	override async reconcilePosition(): Promise<void> {}
}
