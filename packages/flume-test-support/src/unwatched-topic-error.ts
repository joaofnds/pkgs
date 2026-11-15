export class UnwatchedTopicError extends Error {
	constructor(readonly topic: string) {
		super(`no ledger subscription watches topic ${topic}`);
		this.name = "UnwatchedTopicError";
	}
}
