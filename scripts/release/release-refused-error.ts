export class ReleaseRefusedError extends Error {
	override readonly name = "ReleaseRefusedError";

	constructor(readonly reason: string) {
		super(`release refused: ${reason}`);
	}
}
