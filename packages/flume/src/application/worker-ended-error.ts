import type { WorkerFailure } from "./worker-run";

export class WorkerEndedError extends Error {
	constructor(readonly outcome: WorkerFailure) {
		super(`worker ended: ${outcome.reason}`, { cause: outcome.cause });
		this.name = "WorkerEndedError";
	}
}
