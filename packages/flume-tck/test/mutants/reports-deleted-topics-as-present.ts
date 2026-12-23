import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { DeletedTopicHidingStore } from "./deleted-topic-hiding-store";

export class ReportsDeletedTopicsAsPresent extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new DeletedTopicHidingStore(this.inner.topology);
	}
}
