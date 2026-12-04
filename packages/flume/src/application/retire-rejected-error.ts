export type RetireRejectedCause = "not-declared";

export class RetireRejectedError extends Error {
	declare readonly cause: RetireRejectedCause;

	constructor(
		cause: RetireRejectedCause,
		readonly target: { readonly topic: string; readonly subscription: string },
	) {
		super(
			`retire of ${target.topic} ${target.subscription} rejected: ${cause}`,
			{ cause },
		);
		this.name = "RetireRejectedError";
	}
}
