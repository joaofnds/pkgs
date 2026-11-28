export type JsonEncodingFailure =
	"unsupported" | "depth" | "cycle" | "duplicate-key";

export class JsonEncodingError extends Error {
	constructor(readonly reason: JsonEncodingFailure) {
		super(`Cannot encode JSON payload: ${reason}`);
		this.name = "JsonEncodingError";
	}
}
