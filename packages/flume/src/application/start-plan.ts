import { Subscription } from "../domain/subscription";
import { RecordedSettings } from "./recorded-settings";
import { TopologyEnd } from "./topology-end";

export interface StartPlan extends RecordedSettings {
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
}

export interface StartSignals {
	readonly cutoff: AbortSignal;
	readonly deadline: AbortSignal;
}
