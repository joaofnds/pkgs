import { SweepRefusedError } from "../ports/sweep-refused-error";

/**
 * The steps of one topic's sweep, each named by what it writes. A step the
 * broker refused this instance for permission is skipped on every later
 * sweep, so the instances that hold the rights run it while this one runs
 * the rest.
 */
export class PermittedSteps {
	private readonly fresh = new Map<string, unknown>();

	constructor(
		private readonly refused: Set<string>,
		private readonly deniedPermission: (cause: unknown) => boolean,
	) {}

	/** Whether this instance lacks the rights for any step of the topic's sweep. */
	get lacksRights(): boolean {
		return this.refused.size > 0 || this.fresh.size > 0;
	}

	/** Whether the broker has not refused `step` to this instance. */
	permitted(step: string): boolean {
		return !this.refused.has(step) && !this.fresh.has(step);
	}

	/** Runs `work` unless the broker refused it before, and holds a refusal for permission back for {@link refusal}. */
	async run<T>(step: string, work: () => Promise<T>): Promise<T | undefined> {
		if (!this.permitted(step)) return undefined;

		try {
			return await work();
		} catch (cause) {
			if (!this.deniedPermission(cause)) throw cause;

			this.fresh.set(step, cause);

			return undefined;
		}
	}

	/** The refusal the sweep reports at its end, once for each step, and records so later sweeps skip those steps. */
	refusal(): SweepRefusedError | undefined {
		if (this.fresh.size === 0) return undefined;

		for (const step of this.fresh.keys()) this.refused.add(step);
		const causes = [...this.fresh.values()];

		return new SweepRefusedError(
			"permission",
			causes.length === 1
				? causes[0]
				: new AggregateError(causes, "the broker refused several steps"),
		);
	}
}
