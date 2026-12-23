import { RefusedSteps } from "./refused-steps";

export type StepOutcome<T> =
	| { readonly status: "ran"; readonly value: T }
	| { readonly status: "refused" };

export class PermittedSteps {
	private readonly found = new Map<string, unknown>();

	constructor(
		private readonly known: RefusedSteps,
		private readonly deniedPermission: (cause: unknown) => boolean,
	) {}

	get refusals(): ReadonlyMap<string, unknown> {
		return this.found;
	}

	get lacksRights(): boolean {
		return this.found.size > 0 || this.known.resting;
	}

	permitted(step: string): boolean {
		return !this.found.has(step) && !this.known.rests(step);
	}

	async run<T>(step: string, work: () => Promise<T>): Promise<StepOutcome<T>> {
		if (!this.permitted(step)) return { status: "refused" };

		try {
			const value = await work();

			this.known.remove(step);

			return { status: "ran", value };
		} catch (cause) {
			if (!this.deniedPermission(cause)) throw cause;

			this.found.set(step, cause);

			return { status: "refused" };
		}
	}
}
