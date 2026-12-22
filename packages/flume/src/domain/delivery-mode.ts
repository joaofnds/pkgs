import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export const DeliveryMode = {
	Competing: "competing",
	Broadcast: "broadcast",
} as const;

export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode];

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
