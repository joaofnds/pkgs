export class MalformedFrameError extends Error {
	readonly line: string;

	constructor(line: string) {
		super(`the frame "${line}" names no payload size in bytes`);
		this.name = "MalformedFrameError";
		this.line = line;
	}
}
