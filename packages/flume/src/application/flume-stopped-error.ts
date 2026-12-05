export class FlumeStoppedError extends Error {
	constructor() {
		super("stop() was called, so this start(), declare() or retire() ended");
		this.name = "FlumeStoppedError";
	}
}
