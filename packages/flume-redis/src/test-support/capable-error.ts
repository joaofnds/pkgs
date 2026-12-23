/** A failure that carries a delivery's body and a way to acknowledge it, which no observer may reach. */
export class CapableError extends Error {
	readonly body = Uint8Array.of(1);

	ack(): void {}
}
