import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export type SubscriptionStart = "new" | "retained";

export function validateSubscriptionStart(
	start: unknown,
	field: string,
): asserts start is SubscriptionStart {
	if (start !== "new" && start !== "retained")
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: "new or retained",
		});
}
