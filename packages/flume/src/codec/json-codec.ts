import { MAX_PAYLOAD_BYTES, validateFrameSize } from "../domain/frame-limits";
import { Bytes, Codec } from "../ports/codec";
import { JsonDecodingError } from "./json-decoding-error";
import { JsonEncodingError } from "./json-encoding-error";
import { PayloadTooLargeError } from "./payload-too-large-error";

const encoder = new TextEncoder();

function stringify(value: unknown): string {
	let text: string | undefined;
	try {
		text = JSON.stringify(value);
	} catch (cause) {
		throw new JsonEncodingError(cause);
	}
	if (text === undefined) throw new JsonEncodingError();
	return text;
}

export class JsonCodec implements Codec {
	private readonly decoder = new TextDecoder("utf-8", { fatal: true });

	encode(value: unknown): Bytes {
		const bytes = encoder.encode(stringify(value));
		if (bytes.byteLength > MAX_PAYLOAD_BYTES)
			throw new PayloadTooLargeError(MAX_PAYLOAD_BYTES);
		return bytes;
	}

	encodeInto(value: unknown, destination: Uint8Array): number {
		const text = stringify(value);
		const sink = destination.subarray(0, MAX_PAYLOAD_BYTES);

		const { read, written } = encoder.encodeInto(text, sink);
		if (read < text.length) throw new PayloadTooLargeError(sink.byteLength);
		return written;
	}

	decode(body: Bytes): unknown {
		validateFrameSize(body, MAX_PAYLOAD_BYTES);
		try {
			return JSON.parse(this.decoder.decode(body));
		} catch (cause) {
			throw new JsonDecodingError(cause);
		}
	}
}
