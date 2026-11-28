export interface DeliveryExecution {
	readonly signal: AbortSignal;
	now(): number;
	assertCanInvoke(): void;
	assertCanSettle(): void;
}

let finishTracked: (execution: DeliveryExecution) => void;

export class TrackedDeliveryExecution implements DeliveryExecution {
	readonly #finished: () => void;
	readonly signal: AbortSignal;
	readonly now: () => number;
	readonly assertCanInvoke: () => void;
	readonly assertCanSettle: () => void;

	constructor(execution: DeliveryExecution, finished: () => void) {
		this.#finished = finished;
		this.signal = execution.signal;
		this.now = execution.now;
		this.assertCanInvoke = execution.assertCanInvoke;
		this.assertCanSettle = execution.assertCanSettle;
		Object.freeze(this);
	}

	static {
		finishTracked = (execution) => {
			if (#finished in execution) execution.#finished();
		};
	}
}

export function finishHandler(execution: DeliveryExecution | undefined): void {
	if (execution) finishTracked(execution);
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
	return new TrackedDeliveryExecution(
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
