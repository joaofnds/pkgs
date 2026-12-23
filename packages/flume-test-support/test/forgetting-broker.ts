import { BrokerDecorator } from "../src/broker-decorator";

export class ForgettingBroker extends BrokerDecorator {
	override publish(): Promise<void> {
		return Promise.resolve();
	}
}
