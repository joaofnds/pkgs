import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export enum DeliveryMode {
	Competing = "competing",
	Broadcast = "broadcast",
}

export function validateDeliveryMode(
	mode: unknown,
	field = "delivery",
): asserts mode is DeliveryMode {
	if (mode !== DeliveryMode.Competing && mode !== DeliveryMode.Broadcast) {
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: "competing or broadcast",
		});
	}
}
