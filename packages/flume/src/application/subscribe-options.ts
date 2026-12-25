import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { SubscriptionStart } from "../domain/subscription-start";

export interface RetryOptions {
	/**
	 * Deliveries before the event is parked, counting any lost in a crash. 5 by
	 * default.
	 */
	readonly maxAttempts?: number;
}

/**
 * The server records these when the subscription is created, except `slots`
 * and `handlerDeadlineMs`. A later change applies after
 * `declare({ reconcile: true })`, except to `delivery`, which never changes.
 */
export interface SubscribeOptions {
	readonly retry?: RetryOptions;
	/** Competing by default. */
	readonly delivery?: DeliveryMode;
	/**
	 * Whether a subscription created now also gets the events its topic already
	 * holds. `"new"` by default, which leaves them out.
	 */
	readonly from?: SubscriptionStart;
	/** How many handlers run at once in this instance. 4 by default. */
	readonly slots?: number;
	/**
	 * How soon the events of a crashed instance go to another, and the longest
	 * wait between two attempts. 30 seconds by default.
	 */
	readonly leaseMs?: number;
	/**
	 * How long a handler may run before its `signal` aborts. 5 minutes by
	 * default.
	 */
	readonly handlerDeadlineMs?: number;
	/** 14 days by default. */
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
