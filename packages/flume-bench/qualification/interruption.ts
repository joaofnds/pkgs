/** Aborts when the operator interrupts the process, so a run still reaches its cleanup. */
export function interruption(): AbortSignal {
	const interrupted = new AbortController();

	for (const signal of ["SIGINT", "SIGTERM"])
		process.once(signal, () =>
			interrupted.abort(new Error("Local qualification interrupted")),
		);

	return interrupted.signal;
}
