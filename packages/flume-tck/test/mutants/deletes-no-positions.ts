import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class DeletesNoPositions extends TopologyStoreDecorator {
	override async deletePosition(): Promise<void> {}
}
