export class CapableError extends Error {
	readonly body = Uint8Array.of(1);

	ack(): void {}
}
