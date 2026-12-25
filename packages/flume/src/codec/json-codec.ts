import { Bytes, Codec } from "../ports/codec";
import { PayloadTooLargeError } from "../ports/payload-too-large-error";
import { JsonDecodingError } from "./json-decoding-error";
import { JsonEncodingError } from "./json-encoding-error";

const encoder = new TextEncoder();

function stringify(value: unknown): string {
	let text: string | undefined;
	try {
		text = JSON.stringify(value);
	} catch (cause) {
		throw new JsonEncodingError(cause);
	}

	if (text === undefined) {
		throw new JsonEncodingError(
			new TypeError("JSON has no form for undefined, a function or a symbol"),
		);
	}

	return text;
}

export class JsonCodec implements Codec {
	private readonly decoder = new TextDecoder("utf-8", { fatal: true });

	encodeInto(value: unknown, destination: Uint8Array): number {
		const text = stringify(value);
		const { read, written } = encoder.encodeInto(text, destination);
		if (read < text.length) {
			throw new PayloadTooLargeError(destination.byteLength);
		}

		return written;
	}

	decode(body: Bytes): unknown {
		try {
			return JSON.parse(this.decoder.decode(body));
		} catch (cause) {
			throw new JsonDecodingError(cause);
		}
	}
}
