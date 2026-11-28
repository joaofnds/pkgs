import { MAX_PAYLOAD_BYTES, validateFrameSize } from "../domain/frame-limits";
import { Bytes, Codec } from "../ports/codec";
import { JsonDecodingError } from "./json-decoding-error";
import { validateJsonDepth } from "./json-depth";
import { JsonWriter } from "./json-writer";

export class JsonCodec implements Codec {
	private readonly decoder = new TextDecoder("utf-8", { fatal: true });
	private readonly allowPlainObjects: boolean;

	constructor(options: { allowPlainObjects?: boolean } = {}) {
		this.allowPlainObjects = options.allowPlainObjects ?? false;
	}

	encode(value: unknown): Bytes {
		const destination = new Uint8Array(MAX_PAYLOAD_BYTES);
		const written = this.encodeInto(value, destination);

		return destination.slice(0, written);
	}

	encodeInto(value: unknown, destination: Uint8Array): number {
		const sink = destination.subarray(0, MAX_PAYLOAD_BYTES);
		return new JsonWriter(sink, this.allowPlainObjects).write(value);
	}

	decode(body: Bytes): unknown {
		validateFrameSize(body, MAX_PAYLOAD_BYTES);
		try {
			const text = this.decoder.decode(body);
			validateJsonDepth(text);
			return JSON.parse(text);
		} catch (cause) {
			if (cause instanceof JsonDecodingError) throw cause;
			throw new JsonDecodingError("syntax", cause);
		}
	}
}
