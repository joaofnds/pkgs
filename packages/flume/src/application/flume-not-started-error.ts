export class FlumeNotStartedError extends Error {
	constructor() {
		super("call start() before this call, and await it");
		this.name = "FlumeNotStartedError";
	}
}
