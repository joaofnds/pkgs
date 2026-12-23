export function interruption(): AbortSignal {
	const interrupted = new AbortController();

	for (const signal of ["SIGINT", "SIGTERM"])
		process.once(signal, () =>
			interrupted.abort(new Error("Local qualification interrupted")),
		);

	return interrupted.signal;
}
