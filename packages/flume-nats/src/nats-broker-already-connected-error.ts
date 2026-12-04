export class NatsBrokerAlreadyConnectedError extends Error {
	constructor() {
		super("the NATS broker connects once; close() it before connecting again");
		this.name = "NatsBrokerAlreadyConnectedError";
	}
}
