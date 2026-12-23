import { CausedError } from "../ports/caused-error";

export class JsonEncodingError extends CausedError {
	constructor(cause?: unknown) {
		super("Cannot encode the payload as JSON", cause);
		this.name = "JsonEncodingError";
	}
}
