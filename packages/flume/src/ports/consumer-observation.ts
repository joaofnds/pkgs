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
			readonly status: "starting" | "running" | "stopping";
	  }
	| ConsumerOutcome;

export interface ConsumerObservation {
	readonly state: ConsumerState;
	readonly terminal: Promise<ConsumerOutcome>;
	observeTerminal(listener: (outcome: ConsumerOutcome) => void): () => void;
	observeReadFailures(listener: (cause: unknown) => void): void;
	observeSweepFailures(listener: (cause: unknown) => void): void;
}
