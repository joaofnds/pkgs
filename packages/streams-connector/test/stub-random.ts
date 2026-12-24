import { Random } from "../src/random";

export class StubRandom implements Random {
	constructor(private readonly sample: number) {}

	fraction() {
		return this.sample;
	}
}
