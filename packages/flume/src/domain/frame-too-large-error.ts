export class FrameTooLargeError extends Error {
	constructor(
		readonly size: number,
		readonly maximum: number,
	) {
		super(`Frame has ${size} bytes; maximum is ${maximum}`);
		this.name = "FrameTooLargeError";
	}
}
