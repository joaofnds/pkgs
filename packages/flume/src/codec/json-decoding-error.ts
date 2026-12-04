export class JsonDecodingError extends Error {
	constructor(cause: unknown) {
		super("Cannot decode the payload as JSON", { cause });
		this.name = "JsonDecodingError";
	}
}
