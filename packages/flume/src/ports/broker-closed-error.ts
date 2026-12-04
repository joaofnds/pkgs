export class BrokerClosedError extends Error {
	constructor() {
		super("the broker closed before its connect finished");
		this.name = "BrokerClosedError";
	}
}
