export class JsonEncodingError extends Error {
	constructor(cause?: unknown) {
		super("Cannot encode the payload as JSON", { cause });
		this.name = "JsonEncodingError";
	}
}
