import { describeTarget, TopologyTarget } from "../domain/topology-target";

export type RetireRejectedReason =
	"not-declared" | "not-owner" | "active-subscriptions";

export class RetireRejectedError extends Error {
	constructor(
		readonly reason: RetireRejectedReason,
		readonly target: TopologyTarget,
	) {
		super(`retire of ${describeTarget(target)} rejected: ${reason}`);
		this.name = "RetireRejectedError";
	}
}
