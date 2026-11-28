export class JsonDecodingError extends Error {
	constructor(
		readonly reason: "depth" | "syntax",
		cause?: unknown,
	) {
		super(`Cannot decode JSON payload: ${reason}`, { cause });
		this.name = "JsonDecodingError";
	}
}
