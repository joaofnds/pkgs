import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class WritesNoEntries extends TopologyStoreDecorator {
	override async createEntry(): Promise<void> {}
}
