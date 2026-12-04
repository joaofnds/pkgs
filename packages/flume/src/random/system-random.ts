import { Random } from "../ports/random";

export class SystemRandom implements Random {
	fraction(): number {
		return Math.random();
	}

	id(): string {
		return crypto.randomUUID();
	}
}
