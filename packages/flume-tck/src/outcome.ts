export function outcomeOf(call: Promise<void>): Promise<unknown> {
	return call.then(
		() => "resolved",
		(error: unknown) => error,
	);
}
