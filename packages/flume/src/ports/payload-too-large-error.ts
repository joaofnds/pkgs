export class PayloadTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`Payload exceeds ${maxBytes} bytes`);
		this.name = "PayloadTooLargeError";
	}
}
