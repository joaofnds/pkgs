export class BrokerNotAttachedError extends Error {
	constructor() {
		super("the broker is used before a Flume attached it");
		this.name = "BrokerNotAttachedError";
	}
}
