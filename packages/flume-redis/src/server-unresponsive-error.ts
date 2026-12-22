export class ServerUnresponsiveError extends Error {
	constructor(readonly answerWithinMs: number) {
		super(`the server left a ping unanswered for ${answerWithinMs} ms`);
		this.name = "ServerUnresponsiveError";
	}
}
