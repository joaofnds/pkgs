export class TruncatedDeadLetterError extends Error {
	constructor(readonly length: number) {
		super(`dead-letter frame is ${length} bytes, too short for its header`);
		this.name = "TruncatedDeadLetterError";
	}
}
