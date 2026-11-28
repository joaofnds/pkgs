/** Wait for every owned resource before reporting teardown failures. */
export async function joinCleanup(
	work: Iterable<Promise<void> | undefined>,
	after?: () => Promise<void>,
): Promise<void> {
	const outcomes = await Promise.allSettled(work);
	if (after)
		outcomes.push(
			...(await Promise.allSettled([Promise.resolve().then(after)])),
		);
	const failures = outcomes.flatMap((outcome) =>
		outcome.status === "rejected" ? [outcome.reason] : [],
	);
	if (failures.length)
		throw new AggregateError(failures, "NATS cleanup failed");
}
