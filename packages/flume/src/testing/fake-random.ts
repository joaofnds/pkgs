import { Random } from "../ports/random";

/**
 * Hands out the ids in order. Instances that share a server need to share one,
 * or their ids repeat.
 */
export class FakeRandom implements Random {
	private issued = 0;
	private drawn = 0;

	constructor(private readonly sample = 0.5) {
		if (!(sample >= 0 && sample < 1)) {
			throw new RangeError("a random fraction is at least 0 and below 1");
		}
	}

	reset(): void {
		this.issued = 0;
		this.drawn = 0;
	}

	fraction(): number {
		return this.sample;
	}

	id(): string {
		this.issued += 1;
		return `fake-id-${this.issued}`;
	}

	bytes(count: number): Uint8Array {
		return Uint8Array.from({ length: count }, () => this.drawn++);
	}
}
