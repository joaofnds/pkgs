import { GoverningSettings } from "./recorded-settings";
import { SubscriptionEnd } from "./topology-end";

export interface StartPlan {
	readonly ready: ReadonlyMap<string, GoverningSettings>;
	readonly ended: readonly SubscriptionEnd[];
}

export interface StartSignals {
	readonly cutoff: AbortSignal;
	readonly deadline: AbortSignal;
}
