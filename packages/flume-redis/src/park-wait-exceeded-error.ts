export class ParkWaitExceededError extends Error {
	constructor(readonly waitedMs: number) {
		super(
			`a park waited ${waitedMs} ms for the transaction connection without starting, and the delivery stays pending`,
		);
		this.name = "ParkWaitExceededError";
	}
}
