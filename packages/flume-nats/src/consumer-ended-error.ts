export class ConsumerEndedError extends Error {
	constructor() {
		super("NATS consumer ended without a stop request");
		this.name = "ConsumerEndedError";
	}
}
