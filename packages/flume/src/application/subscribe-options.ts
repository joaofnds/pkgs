import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { SubscriptionStart } from "../domain/subscription-start";

export interface RetryOptions {
	/** How many times a message is run before it is parked or dropped: 1 to 20, 5 by default. */
	readonly maxAttempts?: number;
}

export interface SubscribeOptions {
	readonly retry?: RetryOptions;
	readonly delivery?: DeliveryMode;
	readonly from?: SubscriptionStart;
	readonly slots?: number;
	readonly leaseMs?: number;
	readonly handlerDeadlineMs?: number;
	/** How long a parked message is kept before the sweep removes it: 1 hour to 365 days, 14 days by default. */
	readonly parkingAgeMs?: number;
}

export function parseSubscribeOptions({
	retry = {},
	delivery = DeliveryMode.Competing,
	from,
	slots,
	leaseMs,
	handlerDeadlineMs,
	parkingAgeMs,
	...unsupported
}: SubscribeOptions) {
	refuseUnsupportedOptions(unsupported, "subscription");

	return {
		retry: retryPolicy(retry),
		delivery,
		from,
		slots,
		leaseMs,
		handlerDeadlineMs,
		parkingAgeMs,
	};
}

function retryPolicy(retry: RetryOptions): RetryPolicy {
	if (typeof retry !== "object" || retry === null)
		throw new InvalidFlumeConfigurationError({
			field: "subscription.retry",
			requirement: "an object of retry options",
		});

	const { maxAttempts = DEFAULT_MAX_ATTEMPTS, ...unsupported } = retry;

	refuseUnsupportedOptions(unsupported, "subscription.retry");

	return new RetryPolicy({ maxAttempts });
}
