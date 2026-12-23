export function untilAborted<T>(
	work: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	const aborted = Promise.withResolvers<never>();
	const abort = () => aborted.reject(signal.reason);

	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();

	return Promise.race([aborted.promise, work]).finally(() =>
		signal.removeEventListener("abort", abort),
	);
}
