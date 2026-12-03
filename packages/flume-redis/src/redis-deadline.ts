import { Timer } from "./timer";

export async function withRedisDeadline<T>(
	timer: Timer,
	message: string,
	timeoutMs: number,
	parents: AbortSignal[],
	start: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const timeout = new AbortController();
	const signal = AbortSignal.any([...parents, timeout.signal]);
	signal.throwIfAborted();
	const caller = Promise.withResolvers<T>();
	const cancel = () => caller.reject(signal.reason);
	signal.addEventListener("abort", cancel, { once: true });
	const disarm = timer.after(timeoutMs, () =>
		timeout.abort(new Error(message)),
	);
	try {
		const operation = start(signal);
		void operation.then(caller.resolve, caller.reject);
		return await caller.promise;
	} finally {
		signal.removeEventListener("abort", cancel);
		disarm();
	}
}
