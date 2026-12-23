import { PayloadTooLargeError } from "../codec/payload-too-large-error";
import { Bytes, Codec } from "../ports/codec";

export class RawBytesCodec implements Codec {
	encode(value: unknown): Bytes {
		if (!(value instanceof Uint8Array)) {
			throw new Error("RawBytesCodec only encodes Uint8Array");
		}

		return value;
	}

	encodeInto(value: unknown, destination: Bytes): number {
		const body = this.encode(value);
		if (body.byteLength > destination.byteLength) {
			throw new PayloadTooLargeError(destination.byteLength);
		}

		destination.set(body);

		return body.byteLength;
	}

	decode(body: Bytes): unknown {
		return body;
	}
}
