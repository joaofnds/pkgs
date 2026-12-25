export class DeduplicationWaitExceededError extends Error {
	constructor(readonly waitedMs: number) {
		super(
			`an emit waited ${waitedMs} ms for a deduplication connection, and was never sent: each connection runs one emit at a time, so give the broker more with deduplication: { connections }`,
		);
		this.name = "DeduplicationWaitExceededError";
	}
}
