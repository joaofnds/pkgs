import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { SubscriptionStart } from "../domain/subscription-start";

export interface RetryOptions {
	readonly maxAttempts?: number;
}

export interface SubscribeOptions {
	readonly retry?: RetryOptions;
	readonly delivery?: DeliveryMode;
	readonly from?: SubscriptionStart;
	readonly slots?: number;
	readonly leaseMs?: number;
	readonly handlerDeadlineMs?: number;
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
	refuseUnsupportedOptions(
		unsupported,
		"subscription",
		InvalidDeclarationError,
	);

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
	if (typeof retry !== "object" || retry === null) {
		throw new InvalidDeclarationError({
			field: "subscription.retry",
			requirement: "an object of retry options",
		});
	}

	const { maxAttempts = DEFAULT_MAX_ATTEMPTS, ...unsupported } = retry;

	refuseUnsupportedOptions(
		unsupported,
		"subscription.retry",
		InvalidDeclarationError,
	);

	return new RetryPolicy({ maxAttempts });
}
