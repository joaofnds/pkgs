const MAX_SEQUENCE = 2n ** 64n - 1n;
const STREAM_ID = /^(\d+)-(\d+)$/;

/** A Redis stream entry id, `<ms>-<seq>`, ordered as the server orders them. */
export class StreamId {
	private readonly ms: bigint;
	private readonly seq: bigint;

	private constructor(parts: { readonly ms: bigint; readonly seq: bigint }) {
		this.ms = parts.ms;
		this.seq = parts.seq;
	}

	static parse(id: string): StreamId {
		const [, ms, seq] = STREAM_ID.exec(id) ?? [];
		if (ms === undefined || seq === undefined)
			throw new RangeError(`not a stream id: ${id}`);

		return new StreamId({ ms: BigInt(ms), seq: BigInt(seq) });
	}

	next(): StreamId {
		return this.seq === MAX_SEQUENCE
			? new StreamId({ ms: this.ms + 1n, seq: 0n })
			: new StreamId({ ms: this.ms, seq: this.seq + 1n });
	}

	isBefore(other: StreamId): boolean {
		return this.ms < other.ms || (this.ms === other.ms && this.seq < other.seq);
	}

	toString(): string {
		return `${this.ms}-${this.seq}`;
	}
}
