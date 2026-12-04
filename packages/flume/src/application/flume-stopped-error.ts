export class FlumeStoppedError extends Error {
	constructor() {
		super("stop() was called before start() finished, so the start ended");
		this.name = "FlumeStoppedError";
	}
}
