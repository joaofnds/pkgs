export class ReadOnlyServerError extends Error {
	constructor() {
		super(
			"the server is a read-only replica, so flume dials again until it reaches a server that takes writes",
		);
		this.name = "ReadOnlyServerError";
	}
}
