export class FlumeBusyError extends Error {
	constructor() {
		super(
			"a Flume runs one start(), declare() or retire() at a time; await the running call before making the next",
		);
		this.name = "FlumeBusyError";
	}
}
