import { SweepRefusedError } from "../ports/sweep-refused-error";

export class PermittedSteps {
	private readonly fresh = new Map<string, unknown>();

	constructor(
		private readonly refused: Set<string>,
		private readonly deniedPermission: (cause: unknown) => boolean,
	) {}

	get lacksRights(): boolean {
		return this.refused.size > 0 || this.fresh.size > 0;
	}

	permitted(step: string): boolean {
		return !this.refused.has(step) && !this.fresh.has(step);
	}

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
