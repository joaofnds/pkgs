export class LoadingServerError extends Error {
	constructor() {
		super(
			"the server is still loading its dataset, so flume dials again until it can serve",
		);
		this.name = "LoadingServerError";
	}
}
