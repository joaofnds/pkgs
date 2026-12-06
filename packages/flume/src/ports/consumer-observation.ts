export type ConsumerFailureReason =
	| "refused"
	| "lost"
	| "retired"
	| "not-declared"
	| "invalid-record"
	| "unsupported-record-version"
	| "failed";

export interface ConsumerFailure {
	readonly status: "terminal";
	readonly reason: ConsumerFailureReason;
	readonly cause?: unknown;
}

export type ConsumerOutcome = { readonly status: "stopped" } | ConsumerFailure;

export type ConsumerState =
	| {
			readonly status:
				"registered" | "starting" | "running" | "stalled" | "draining";
	  }
	| ConsumerOutcome;

export interface ConsumerObservation {
	readonly state: ConsumerState;
	readonly terminal: Promise<ConsumerOutcome>;
	observeTerminal(listener: (outcome: ConsumerOutcome) => void): () => void;
	/** Calls `listener` with each read that fails without ending the consumer. */
	observeReadFailures(listener: (cause: unknown) => void): void;
	/** Calls `listener` with each step of the retention sweep the consumer runs that fails, which runs again at its next turn. */
	observeSweepFailures(listener: (cause: unknown) => void): void;
}
