import { Broker, RetentionSweep } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";

export class RetentionAlteredBroker extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly alter: (retention: RetentionSweep) => RetentionSweep,
	) {
		super(inner);
	}

	override get retention(): RetentionSweep {
		return this.alter(this.inner.retention);
	}
}
