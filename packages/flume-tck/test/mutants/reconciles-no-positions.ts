import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { UnchangedPositionsStore } from "./unchanged-positions-store";

export class ReconcilesNoPositions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new UnchangedPositionsStore(this.inner.topology);
	}
}
