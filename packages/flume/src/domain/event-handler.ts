import { Event } from "./event";
import { InvalidDeclarationError } from "./invalid-declaration-error";

export interface HandlerContext {
	/**
	 * Aborts at the handler's deadline, when `stop()` runs out of time, and when
	 * the subscription ends.
	 */
	readonly signal: AbortSignal;
}

export interface EventHandler<T = unknown> {
	/**
	 * Can run more than once for the same event. When it throws, the event runs
	 * again later until its attempts run out, and a `PermanentFailure` parks it at
	 * once.
	 */
	readonly handle: (event: Event<T>, context: HandlerContext) => Promise<void>;
}

export function validHandler<T>(handler: EventHandler<T>): EventHandler<T> {
	if (
		typeof handler !== "object" ||
		handler === null ||
		typeof handler.handle !== "function"
	) {
		throw new InvalidDeclarationError({
			field: "subscription.handler",
			requirement: "an object with a handle method",
		});
	}

	return handler;
}
