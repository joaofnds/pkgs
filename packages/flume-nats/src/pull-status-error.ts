export class PullStatusError extends Error {
	constructor(
		readonly code: number,
		readonly description: string,
	) {
		super(`the server ended a pull with status ${code} ${description}`);
		this.name = "PullStatusError";
	}
}
