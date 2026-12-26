import { OnEvent } from "@nestjs/event-emitter";

import { BeeListener } from "./listener";
import { EventRegistry } from "./registry";
import { OnBackgroundEventOptions } from "./types";

export const registry = new EventRegistry();

/**
 * Runs the method in a job of its own for each event, so it is retried apart from
 * the event's other listeners. When its parameter's class has a static `fromPlain`,
 * the method gets what that returns, since a job keeps its payload as JSON.
 */
export function OnBackgroundEvent(
	event: string,
	options: OnBackgroundEventOptions = {},
): MethodDecorator {
	return (
		prototype: object,
		method: string | symbol,
		descriptor: PropertyDescriptor,
	) => {
		const listener = new BeeListener({
			event,
			target: `${prototype.constructor.name}.${String(method)}`,
			options,
		});
		const handle = descriptor.value;
		const PayloadClass = Reflect.getMetadata(
			"design:paramtypes",
			prototype,
			method,
		)?.at(0);

		registry.register(listener);

		if (typeof PayloadClass?.fromPlain === "function") {
			descriptor.value = function (this: unknown, plain: unknown) {
				return handle.call(this, PayloadClass.fromPlain(plain));
			};
		}

		OnEvent(listener.targetedEvent, {
			async: false,
			promisify: true,
			suppressErrors: false,
		})(prototype, method, descriptor);
	};
}
