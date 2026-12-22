import { ForwardingBroker } from "./forwarding-broker";

/** Confirms each publish and stores none, as a broker that lost its disk after answering does. */
export class ForgettingBroker extends ForwardingBroker {
	publish(): Promise<void> {
		return Promise.resolve();
	}
}
