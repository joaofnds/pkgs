import { Subscription } from "../domain/subscription";

export type TopologyEndReason =
	| "lost"
	| "retired"
	| "not-declared"
	| "invalid-record"
	| "unsupported-record-version";

export interface TopologyEnd {
	readonly subscription: Subscription;
	readonly reason: TopologyEndReason;
}
