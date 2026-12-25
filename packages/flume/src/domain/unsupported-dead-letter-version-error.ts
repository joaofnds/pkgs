export class UnsupportedDeadLetterVersionError extends Error {
	constructor(readonly version: number) {
		super(`unsupported dead letter version ${version}`);
		this.name = "UnsupportedDeadLetterVersionError";
	}
}
