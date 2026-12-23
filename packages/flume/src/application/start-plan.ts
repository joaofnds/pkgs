import { GoverningSettings } from "./recorded-settings";
import { TopologyEnd } from "./topology-end";

export interface StartPlan {
	readonly ready: ReadonlyMap<string, GoverningSettings>;
	readonly ended: readonly TopologyEnd[];
}

export interface StartSignals {
	readonly cutoff: AbortSignal;
	readonly deadline: AbortSignal;
}
