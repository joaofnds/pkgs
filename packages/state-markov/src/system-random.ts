import { Random } from "./random";

export class SystemRandom implements Random {
	fraction(): number {
		return Math.random();
	}
}
