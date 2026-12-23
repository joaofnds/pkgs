import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesNoPositions extends TopologyStoreDecorator {
	override async createPosition(): Promise<void> {}
}
