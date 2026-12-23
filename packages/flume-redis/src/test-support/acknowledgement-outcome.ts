export async function acknowledgementOutcome(
	promise: Promise<void>,
): Promise<string> {
	return promise.then(
		() => "acknowledged",
		(error: Error) => error.message,
	);
}
