export type RetireRejectedCause =
	"not-declared" | "not-owner" | "active-subscriptions";

export interface RetiredName {
	readonly topic: string;
	readonly subscription?: string;
}

export class RetireRejectedError extends Error {
	declare readonly cause: RetireRejectedCause;

	constructor(
		cause: RetireRejectedCause,
		readonly target: RetiredName,
	) {
		super(`retire of ${describe(target)} rejected: ${cause}`, { cause });
		this.name = "RetireRejectedError";
	}
}

function describe({ topic, subscription }: RetiredName): string {
	return subscription === undefined
		? `topic ${topic}`
		: `subscription ${subscription} on ${topic}`;
}
