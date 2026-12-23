export class UnlistedPositionError extends Error {
	constructor(readonly position: string) {
		super(`no listing returns the position ${JSON.stringify(position)}`);
		this.name = "UnlistedPositionError";
	}
}
