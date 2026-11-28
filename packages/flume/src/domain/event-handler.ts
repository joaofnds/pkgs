import { Event } from "./event";

export interface HandlerContext {
	readonly signal: AbortSignal;
}

export interface EventHandler<T = unknown> {
	handle(event: Event<T>, context: HandlerContext): Promise<void>;
}
