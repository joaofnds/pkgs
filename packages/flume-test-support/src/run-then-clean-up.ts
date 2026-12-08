/** Runs `run`, then every cleanup step in order whatever happened, and reports every failure: one alone, several in an AggregateError led by the run's own. */
export async function runThenCleanUp<T>(
	run: () => Promise<T>,
	cleanUp: readonly (() => Promise<void>)[],
): Promise<T> {
	const outcome = await settle(run);
	const failures = outcome.status === "rejected" ? [outcome.reason] : [];
	for (const step of cleanUp) {
		const stepped = await settle(step);
		if (stepped.status === "rejected") failures.push(stepped.reason);
	}

	if (outcome.status === "fulfilled" && failures.length === 0)
		return outcome.value;

	throw failures.length === 1
		? failures[0]
		: new AggregateError(failures, "the run or its cleanup failed");
}

async function settle<T>(
	work: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
	try {
		return { status: "fulfilled", value: await work() };
	} catch (reason) {
		return { status: "rejected", reason };
	}
}
