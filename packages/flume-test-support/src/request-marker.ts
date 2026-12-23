import { StringDecoder } from "node:string_decoder";
import { ConnectionPair } from "./connection-pair";

interface RequestStream {
	readonly decoder: StringDecoder;
	overlap: Buffer;
}

/** Finds a text in what one connection sends, whatever its case and wherever the reads split it. */
export class RequestMarker {
	private readonly streams = new WeakMap<ConnectionPair, RequestStream>();
	private readonly needle: Buffer;

	constructor(text: string) {
		if (!text.length) throw new Error("request marker must be nonempty");

		this.needle = Buffer.from(text.toUpperCase());
	}

	matches(pair: ConnectionPair, chunk: Buffer): boolean {
		const stream = this.streamOf(pair);
		const wholeCodePoints = stream.decoder.write(chunk);
		const request = Buffer.concat([
			stream.overlap,
			Buffer.from(wholeCodePoints.toUpperCase()),
		]);

		stream.overlap = Buffer.from(
			request.subarray(Math.max(0, request.length - this.needle.length + 1)),
		);

		return request.includes(this.needle);
	}

	private streamOf(pair: ConnectionPair): RequestStream {
		const existing = this.streams.get(pair);
		if (existing) return existing;

		const created: RequestStream = {
			decoder: new StringDecoder("utf8"),
			overlap: Buffer.alloc(0),
		};

		this.streams.set(pair, created);

		return created;
	}
}
