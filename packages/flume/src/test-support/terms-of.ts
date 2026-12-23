import { SubscriptionTerms } from "../application/governing-terms";
import { Subscription } from "../index";

export function termsOf(
	...subs: Subscription[]
): ReadonlyMap<string, SubscriptionTerms> {
	return new Map(
		subs.map((sub) => [
			sub.key(),
			{ leaseMs: sub.leaseMs, maxAttempts: sub.retry.maxAttempts },
		]),
	);
}
