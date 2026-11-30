export class WorkerAlreadyStartedError extends Error {
	constructor() {
		super(
			"worker already started or stopped; register every subscription before start() and create a new worker for a new run",
		);
		this.name = "WorkerAlreadyStartedError";
	}
}
