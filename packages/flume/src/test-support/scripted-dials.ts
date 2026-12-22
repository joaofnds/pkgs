type Answer = () => Promise<string>;

/** A server that answers each dial with the next outcome it was given. */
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
		for (const cause of causes)
			this.answersLeft.push(() => Promise.reject(cause));
	}

	/** Holds the next dial open until the caller settles it. */
	holds(): PromiseWithResolvers<string> {
		const held = Promise.withResolvers<string>();
		this.answersLeft.push(() => held.promise);
		return held;
	}
}
