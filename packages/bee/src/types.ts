import { JobsOptions } from "bullmq";

export interface OnBackgroundEventOptions {
	/** Overrides the module's `defaultJobOptions` for this listener. */
	readonly job?: JobsOptions;
}

export interface BackgroundJob {
	readonly targetedEvent: string;
	readonly payload: unknown;
}
