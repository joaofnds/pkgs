import { Broker, RetentionSweep } from "@joaofnds/flume/adapter";

import { BrokerDecorator } from "../src/broker-decorator";
import { UnrecordedLosses } from "./unrecorded-losses";

export class RefusingLossRecords extends BrokerDecorator {
	private readonly refusing: RetentionSweep;

	constructor(inner: Broker) {
		super(inner);
		this.refusing = new UnrecordedLosses(inner.retention);
	}

	override get retention(): RetentionSweep {
		return this.refusing;
	}
}
