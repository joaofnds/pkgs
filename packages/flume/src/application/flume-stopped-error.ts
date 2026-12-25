export class FlumeStoppedError extends Error {
	constructor() {
		super(
			"this Flume was stopped, by stop() or by a start() that failed; build a new Flume for a new run",
		);
		this.name = "FlumeStoppedError";
	}
}
