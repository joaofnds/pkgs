import net from "node:net";
import { StringDecoder } from "node:string_decoder";

export interface ProxiedPair {
	readonly client: net.Socket;
	readonly upstream: net.Socket;
}

export class RequestMarker {
	private readonly streams = new WeakMap<
		ProxiedPair,
		{ decoder: StringDecoder; suffix: Buffer }
	>();
	private readonly needle: Buffer;

	constructor(text: string) {
		if (!text.length) throw new Error("request marker must be nonempty");

		this.needle = Buffer.from(text.toUpperCase());
	}

	matches(pair: ProxiedPair, chunk: Buffer | string): boolean {
		let stream = this.streams.get(pair);
		if (!stream) {
			stream = { decoder: new StringDecoder("utf8"), suffix: Buffer.alloc(0) };
			this.streams.set(pair, stream);
		}
		// A read can end inside a UTF-8 code point. Fold only complete code
		// points, then search their bytes with this socket's prior overlap.
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		const normalized = Buffer.from(stream.decoder.write(bytes).toUpperCase());
		const request = Buffer.concat([stream.suffix, normalized]);
		const offset = Math.max(0, request.length - this.needle.length + 1);

		stream.suffix = Buffer.from(request.subarray(offset));

		return request.includes(this.needle);
	}
}
