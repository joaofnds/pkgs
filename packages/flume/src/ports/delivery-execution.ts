export interface DeliveryExecution {
	readonly signal: AbortSignal;
	now(): number;
	assertCanInvoke(): void;
	assertCanSettle(): void;
}

const completions = new WeakMap<DeliveryExecution, () => void>();

export function trackHandler(
	execution: DeliveryExecution,
	finished: () => void,
): DeliveryExecution {
	const handle = Object.freeze(execution);
	completions.set(handle, finished);
	return handle;
}

export function finishHandler(execution: DeliveryExecution | undefined): void {
	if (execution) completions.get(execution)?.();
}

/** Narrow a delivery to its originating transport session. */
export function guardDeliveryExecution(
	execution: DeliveryExecution,
	verify: () => void,
): DeliveryExecution {
	const { signal } = execution;
	const current = () => {
		signal.throwIfAborted();
		verify();
	};
	return trackHandler(
		{
			signal,
			now: () => execution.now(),
			assertCanInvoke() {
				current();
				execution.assertCanInvoke();
			},
			assertCanSettle() {
				current();
				execution.assertCanSettle();
			},
		},
		() => finishHandler(execution),
	);
}
