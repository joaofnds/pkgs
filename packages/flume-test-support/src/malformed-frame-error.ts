export class MalformedFrameError extends Error {
	readonly line: string;

	constructor(line: string) {
		super(`the frame "${line}" names no size`);
		this.name = "MalformedFrameError";
		this.line = line;
	}
}
