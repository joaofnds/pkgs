import { StoredEntry } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReadsEveryEntryAsAbsent extends TopologyStoreDecorator {
	override async readEntry(): Promise<StoredEntry> {
		return { kind: "absent" };
	}
}
