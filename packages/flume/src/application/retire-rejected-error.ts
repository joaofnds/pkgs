export type RetireRejectedReason =
	"not-declared" | "not-owner" | "active-subscriptions";

export interface RetiredName {
	readonly topic: string;
	readonly subscription?: string;
}

export class RetireRejectedError extends Error {
	constructor(
		readonly reason: RetireRejectedReason,
		readonly target: RetiredName,
	) {
		super(`retire of ${describe(target)} rejected: ${reason}`);
		this.name = "RetireRejectedError";
	}
}

function describe({ topic, subscription }: RetiredName): string {
	return subscription === undefined
		? `topic ${topic}`
		: `subscription ${subscription} on ${topic}`;
}
