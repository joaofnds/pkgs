import { Subscription } from "../domain/subscription";
import { RecordedSettings } from "./recorded-settings";
import { TopologyEnd } from "./topology-end";

export interface StartPlan extends RecordedSettings {
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
}

export interface StartSignals {
	/** Ends the start's preparations. */
	readonly cutoff: AbortSignal;
	/** Ends the wait for the stops of a failed start. */
	readonly deadline: AbortSignal;
}
