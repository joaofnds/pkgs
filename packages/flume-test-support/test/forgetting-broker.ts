import { ForwardingBroker } from "./forwarding-broker";

export class ForgettingBroker extends ForwardingBroker {
	publish(): Promise<void> {
		return Promise.resolve();
	}
}
