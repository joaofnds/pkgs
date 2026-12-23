export class ServerUnresponsiveError extends Error {
	constructor(readonly answerWithinMs: number) {
		super(`the server left a check unanswered for ${answerWithinMs} ms`);
		this.name = "ServerUnresponsiveError";
	}
}
