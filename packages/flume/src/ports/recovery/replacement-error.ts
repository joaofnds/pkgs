export type ReplacementFailure =
	| "already-recovering"
	| "queue-full"
	| "exhausted"
	| "episode-timeout"
	| "attempt-timeout"
	| "stopped"
	| "retirement-failed";

export class ReplacementError extends Error {
	constructor(
		readonly reason: ReplacementFailure,
		options?: ErrorOptions,
	) {
		super(`Managed replacement: ${reason}`, options);
		this.name = "ReplacementError";
	}
}
