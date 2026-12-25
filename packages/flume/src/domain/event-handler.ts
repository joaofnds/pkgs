import { Event } from "./event";
import { InvalidDeclarationError } from "./invalid-declaration-error";

export interface HandlerContext {
	readonly signal: AbortSignal;
}

export interface EventHandler<T = unknown> {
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
