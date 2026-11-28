export interface SubmissionLedger {
	readonly producers: number;
	readonly maxPerProducer: number;
	readonly memory: SharedArrayBuffer;
}

export function submissionLedger(
	producers: number,
	maxPerProducer = 2 ** 22,
): SubmissionLedger {
	const words = producers + producers * Math.ceil(maxPerProducer / 32);
	return {
		producers,
		maxPerProducer,
		memory: new SharedArrayBuffer(4 * words),
	};
}

export class SaturationSubmissions {
	private readonly issued: Uint32Array<SharedArrayBuffer>;
	private readonly confirmed: Uint32Array<SharedArrayBuffer>;
	constructor(private readonly ledger: SubmissionLedger) {
		this.issued = new Uint32Array(ledger.memory, 0, ledger.producers);
		this.confirmed = new Uint32Array(ledger.memory, 4 * ledger.producers);
	}
	submit(producer: number, bytes: number): Buffer {
		if (
			!Number.isInteger(producer) ||
			producer < 0 ||
			producer >= this.ledger.producers ||
			bytes < 8
		)
			throw new Error("invalid saturation submission");
		const n = Atomics.add(this.issued, producer, 1);
		if (n >= this.ledger.maxPerProducer)
			throw new Error("saturation submission limit reached");
		const body = Buffer.alloc(bytes, 1);
		body.writeUInt32LE(producer);
		body.writeUInt32LE(n, 4);
		return body;
	}
	confirm(body: Uint8Array, expectedProducer?: number): boolean {
		if (body.byteLength < 8)
			throw new Error("missing saturation submission identity");
		const id = new DataView(body.buffer, body.byteOffset, body.byteLength);
		const producer = id.getUint32(0, true),
			sequence = id.getUint32(4, true);
		if (
			producer >= this.ledger.producers ||
			sequence >= this.ledger.maxPerProducer ||
			sequence >= Atomics.load(this.issued, producer)
		)
			throw new Error("received an unknown saturation submission");
		if (expectedProducer !== undefined && producer !== expectedProducer)
			throw new Error("received a submission for another independent topic");
		const word =
			producer * Math.ceil(this.ledger.maxPerProducer / 32) +
			Math.floor(sequence / 32);
		const bit = 1 << (sequence % 32);
		return (Atomics.or(this.confirmed, word, bit) & bit) === 0;
	}
}
