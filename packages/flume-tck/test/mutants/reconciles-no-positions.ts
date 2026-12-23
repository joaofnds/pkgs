import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReconcilesNoPositions extends TopologyStoreDecorator {
	override async reconcilePosition(): Promise<void> {}
}
