export class FlumeAlreadyStartedError extends Error {
	constructor() {
		super(
			"a Flume starts once; declare every topic and subscription before start() and build a new Flume for a new run",
		);
		this.name = "FlumeAlreadyStartedError";
	}
}
