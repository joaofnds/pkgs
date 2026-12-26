import { Random } from "../random";

/** Draws the fractions it is given, in turn, and starts over after the last. */
export class FixedRandom implements Random {
	private drawn = 0;

	constructor(private readonly fractions: readonly number[]) {}

	fraction(): number {
		return this.fractions[this.drawn++ % this.fractions.length];
	}
}
