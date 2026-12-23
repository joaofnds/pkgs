const MAX_PART = 2n ** 64n - 1n;
const STREAM_ID = /^(0|[1-9]\d*)-(0|[1-9]\d*)$/;

interface StreamIdParts {
	readonly ms: bigint;
	readonly seq: bigint;
}

/** A Redis stream entry id, `<ms>-<seq>`, ordered as the server orders them. */
export class StreamId {
	private readonly ms: bigint;
	private readonly seq: bigint;

	private constructor(parts: StreamIdParts) {
		this.ms = parts.ms;
		this.seq = parts.seq;
	}

	static canParse(id: string): boolean {
		return partsOf(id) !== undefined;
	}

	static parse(id: string): StreamId {
		const parts = partsOf(id);
		if (parts === undefined) throw new RangeError(`not a stream id: ${id}`);

		return new StreamId(parts);
	}

	/** The first id an entry added at or after `timeMs` can have. */
	static firstAt(timeMs: number): StreamId {
		return new StreamId({ ms: BigInt(Math.ceil(timeMs)), seq: 0n });
	}

	get isLast(): boolean {
		return this.ms === MAX_PART && this.seq === MAX_PART;
	}

	next(): StreamId {
		return this.seq === MAX_PART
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

function partsOf(id: string): StreamIdParts | undefined {
	const [, ms, seq] = STREAM_ID.exec(id) ?? [];
	if (ms === undefined || seq === undefined) return undefined;

	const parts = { ms: BigInt(ms), seq: BigInt(seq) };

	return parts.ms > MAX_PART || parts.seq > MAX_PART ? undefined : parts;
}
