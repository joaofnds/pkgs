import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { Broker, RetentionSweep } from "@joaofnds/flume/adapter";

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
