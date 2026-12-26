import { BrokerFactory } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";

import { BrokerDecorator } from "../src/broker-decorator";

export function observingClose(
	factory: BrokerFactory,
	closing: () => void,
): BrokerFactory {
	return (instance) => new CloseObserved(factory(instance), closing);
}

class CloseObserved extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly closing: () => void,
	) {
		super(inner);
	}

	override close(signal: AbortSignal): Promise<void> {
		this.closing();
		return super.close(signal);
	}
}
