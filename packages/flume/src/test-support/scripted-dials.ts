import { FakeClock } from "../testing/fake-clock";
import { elapse } from "./elapse";

type Answer = () => Promise<string>;

export class ScriptedDials {
	private readonly answersLeft: Answer[] = [];
	dials = 0;

	readonly dial = (): Promise<string> => {
		this.dials += 1;

		const answer = this.answersLeft.shift();
		if (!answer) throw new Error("no answer is left for this dial");

		return answer();
	};

	answers(session: string): void {
		this.answersLeft.push(async () => session);
	}

	fails(...causes: readonly Error[]): void {
		for (const cause of causes) {
			this.answersLeft.push(() => Promise.reject(cause));
		}
	}

	async dialsAfterEach({
		clock,
		steps,
		stepMs,
	}: {
		readonly clock: FakeClock;
		readonly steps: number;
		readonly stepMs: number;
	}): Promise<number[]> {
		const dials: number[] = [];

		for (let step = 0; step < steps; step += 1) {
			await elapse(clock, stepMs);
			dials.push(this.dials);
		}

		return dials;
	}

	holds(): PromiseWithResolvers<string> {
		const held = Promise.withResolvers<string>();

		this.answersLeft.push(() => held.promise);

		return held;
	}
}
