import { Subscription } from "../domain/subscription";
import { CountedSlots } from "../mechanism/counted-slots";
import { ConsumerTerms } from "../ports/consumer";

export function consumerTerms(
	sub: Subscription,
	overrides: Partial<ConsumerTerms> = {},
): ConsumerTerms {
	return {
		slots: new CountedSlots(sub.slots),
		leaseMs: sub.leaseMs,
		removesAcknowledged: false,
		...overrides,
	};
}
