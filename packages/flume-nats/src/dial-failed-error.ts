import { observeFailure } from "@joaofnds/flume/adapter";

export class DialFailedError extends Error {
	constructor(
		readonly servers: readonly string[],
		cause: unknown,
	) {
		super(
			`could not connect to ${servers.join(", ")}: ${observeFailure(cause).message}`,
			{ cause },
		);
		this.name = "DialFailedError";
	}
}
