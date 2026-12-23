import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { PermittedSteps } from "./permitted-steps";
import { RefusedSteps } from "./refused-steps";

export interface SweepPermissionsOptions {
	readonly clock: Clock;
	readonly deniedPermission: (cause: unknown) => boolean;
}

export class SweepPermissions {
	private readonly refused = new Map<string, RefusedSteps>();

	constructor(private readonly options: SweepPermissionsOptions) {}

	/** Rejects with a refusal once for each step the broker refuses, until that step has run again. */
	async attempt<T>(
		topic: Topic,
		work: (steps: PermittedSteps) => Promise<T>,
	): Promise<T> {
		const known = this.refusedOn(topic);
		const steps = new PermittedSteps(known, this.options.deniedPermission);
		const result = await work(steps);
		const unreported = [...steps.refusals].filter(
			([step]) => !known.includes(step),
		);

		for (const step of steps.refusals.keys()) known.add(step);

		if (unreported.length > 0) throw refusalOf(unreported);

		return result;
	}

	private refusedOn(topic: Topic): RefusedSteps {
		const known =
			this.refused.get(topic.key()) ?? new RefusedSteps(this.options.clock);

		this.refused.set(topic.key(), known);

		return known;
	}
}

function refusalOf(
	refusals: readonly (readonly [step: string, cause: unknown])[],
): SweepRefusedError {
	const causes = refusals.map(([, cause]) => cause);

	return new SweepRefusedError({
		reason: "permission",
		steps: refusals.map(([step]) => step),
		cause:
			causes.length === 1
				? causes[0]
				: new AggregateError(causes, "the broker refused several steps"),
	});
}
