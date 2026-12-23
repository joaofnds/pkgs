import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsReplacementsWithoutWriting extends TopologyStoreDecorator {
	override async replaceEntry(): Promise<boolean> {
		return true;
	}
}
