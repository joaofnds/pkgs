import { Subscription } from "../domain/subscription";

export type TopologyEndReason = "lost" | "retired";

export interface TopologyEnd {
	readonly subscription: Subscription;
	readonly reason: TopologyEndReason;
}
