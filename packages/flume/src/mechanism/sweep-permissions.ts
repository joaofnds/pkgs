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

	async attempt<T>(
		topic: Topic,
		work: (steps: PermittedSteps) => Promise<T>,
	): Promise<T> {
		const known = this.refusedOn(topic);
		const steps = new PermittedSteps(known, this.options.deniedPermission);

		let result: T;

		try {
			result = await work(steps);
		} catch (cause) {
			const unreported = restRefused(steps, known);
			if (unreported.length === 0) throw cause;

			throw refusalOf(unreported, [cause]);
		}

		const unreported = restRefused(steps, known);
		if (unreported.length > 0) throw refusalOf(unreported, []);

		return result;
	}

	private refusedOn(topic: Topic): RefusedSteps {
		const known = this.refused.get(topic.name);
		if (known !== undefined) return known;

		const refused = new RefusedSteps(this.options.clock);

		this.refused.set(topic.name, refused);

		return refused;
	}
}

type StepRefusal = readonly [step: string, cause: unknown];

function restRefused(
	steps: PermittedSteps,
	known: RefusedSteps,
): readonly StepRefusal[] {
	const refusals = Array.from(steps.refusals);
	const unreported = refusals.filter(([step]) => !known.includes(step));

	for (const [step] of refusals) known.add(step);

	return unreported;
}

function refusalOf(
	refusals: readonly StepRefusal[],
	failures: readonly unknown[],
): SweepRefusedError {
	const causes = refusals.map(([, cause]) => cause).concat(failures);
	return new SweepRefusedError({
		reason: "permission",
		steps: refusals.map(([step]) => step),
		cause:
			causes.length === 1
				? causes[0]
				: new AggregateError(causes, "several steps of the sweep failed"),
	});
}
