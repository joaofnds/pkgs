export class FlumeStoppedError extends Error {
	constructor() {
		super("stop() was called before this call finished");
		this.name = "FlumeStoppedError";
	}
}
