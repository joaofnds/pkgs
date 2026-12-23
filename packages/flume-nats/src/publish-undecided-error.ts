export class PublishUndecidedError extends Error {
	constructor(cause: unknown) {
		super(
			"the server was still storing an earlier copy of the message, and no repeat learned whether it did",
			{ cause },
		);
		this.name = "PublishUndecidedError";
	}
}
