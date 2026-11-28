import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export enum DeliveryMode {
	Competing = "competing",
	Broadcast = "broadcast",
}

export function validateDeliveryMode(mode: DeliveryMode): void {
	if (mode !== DeliveryMode.Competing && mode !== DeliveryMode.Broadcast) {
		throw new InvalidFlumeConfigurationError(
			"delivery",
			"competing or broadcast",
		);
	}
}
