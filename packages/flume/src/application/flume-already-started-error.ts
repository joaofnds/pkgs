export class FlumeAlreadyStartedError extends Error {
	constructor() {
		super(
			"a Flume starts once and runs no declare() or retire() once started; build a new Flume for a new run",
		);
		this.name = "FlumeAlreadyStartedError";
	}
}
