export function untilAborted<T>(
	work: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		work.catch(() => {});
		return Promise.reject(signal.reason);
	}

	const aborted = Promise.withResolvers<never>();
	const abort = () => aborted.reject(signal.reason);

	signal.addEventListener("abort", abort, { once: true });

	return Promise.race([work, aborted.promise]).finally(() =>
		signal.removeEventListener("abort", abort),
	);
}
