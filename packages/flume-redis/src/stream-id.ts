const MAX_SEQUENCE = 2n ** 64n - 1n;
const STREAM_ID = /^(\d+)-(\d+)$/;

/** A Redis stream entry id, `<ms>-<seq>`, ordered as the server orders them. */
export class StreamId {
	private constructor(
		private readonly ms: bigint,
		private readonly seq: bigint,
	) {}

	static parse(id: string): StreamId {
		const [, ms, seq] = STREAM_ID.exec(id) ?? [];
		if (ms === undefined || seq === undefined)
			throw new RangeError(`not a stream id: ${id}`);

		return new StreamId(BigInt(ms), BigInt(seq));
	}

	next(): StreamId {
		return this.seq === MAX_SEQUENCE
			? new StreamId(this.ms + 1n, 0n)
			: new StreamId(this.ms, this.seq + 1n);
	}

	isBefore(other: StreamId): boolean {
		return this.ms < other.ms || (this.ms === other.ms && this.seq < other.seq);
	}

	toString(): string {
		return `${this.ms}-${this.seq}`;
	}
}
