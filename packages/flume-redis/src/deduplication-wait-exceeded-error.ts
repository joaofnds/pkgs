export class DeduplicationWaitExceededError extends Error {
	constructor(readonly waitedMs: number) {
		super(
			`an emit waited ${waitedMs} ms for a deduplication connection, and was never sent`,
		);
		this.name = "DeduplicationWaitExceededError";
	}
}
