import { Broker, RetentionSweep } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";

export class RetentionAlteredBroker extends BrokerDecorator {
	private readonly altered: RetentionSweep;

	constructor(
		inner: Broker,
		alter: (retention: RetentionSweep) => RetentionSweep,
	) {
		super(inner);
		this.altered = alter(inner.retention);
	}

	override get retention(): RetentionSweep {
		return this.altered;
	}
}
