export class ParkAbortedError extends Error {
	constructor(readonly attempts: number) {
		super(
			`a park was aborted ${attempts} times by writes to its parking stream, and the delivery stays pending`,
		);
		this.name = "ParkAbortedError";
	}
}
