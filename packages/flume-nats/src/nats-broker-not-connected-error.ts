export class NatsBrokerNotConnectedError extends Error {
	constructor() {
		super("the NATS broker is used before connect() resolved");
		this.name = "NatsBrokerNotConnectedError";
	}
}
