import { describe, expect, it } from "bun:test";

import { SubscriptionEntry } from "../domain/subscription-entry";
import { ordersSubscription } from "../test-support/orders-subscription";
import { recordedTerms } from "./recorded-terms";

describe(recordedTerms, () => {
	const recorded = SubscriptionEntry.of(
		ordersSubscription("charge", { leaseMs: 30_000, maxAttempts: 3 }),
		0,
	);

	it("takes the lease the broker enforces over the recorded one", () => {
		const terms = recordedTerms(
			{ kind: "present", settings: [], leaseMs: 5_000 },
			recorded,
		);

		expect(terms).toEqual({ leaseMs: 5_000, maxAttempts: 3 });
	});

	it("takes the recorded lease where the broker enforces none", () => {
		const terms = recordedTerms({ kind: "present", settings: [] }, recorded);

		expect(terms).toEqual({ leaseMs: 30_000, maxAttempts: 3 });
	});

	it("takes the recorded lease of a position that is gone", () => {
		const terms = recordedTerms(
			{ kind: "absent", lost: ["messages"] },
			recorded,
		);

		expect(terms).toEqual({ leaseMs: 30_000, maxAttempts: 3 });
	});
});
