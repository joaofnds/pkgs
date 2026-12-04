export class TopologyLostError extends Error {
	constructor(cause?: unknown) {
		super("topology lost: a stream or position flume declared is gone", {
			cause,
		});
		this.name = "TopologyLostError";
	}
}
