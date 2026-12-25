import { SubscriptionAddress } from "../domain/subscription-address";
import { describeTarget, TopologyTarget } from "../domain/topology-target";

export type RetireRejection =
	| { readonly reason: "not-declared" }
	| { readonly reason: "not-owner"; readonly owner: string }
	| {
			readonly reason: "active-subscriptions";
			readonly activeSubscriptions: readonly SubscriptionAddress[];
	  };

export type RetireRejectedReason = RetireRejection["reason"];

export class RetireRejectedError extends Error {
	readonly reason: RetireRejectedReason;

	constructor(
		readonly target: TopologyTarget,
		readonly rejection: RetireRejection,
	) {
		super(
			`retire of ${describeTarget(target)} rejected (${rejection.reason}): ${meaningOf(rejection)}`,
		);
		this.name = "RetireRejectedError";
		this.reason = rejection.reason;
	}
}

function meaningOf(rejection: RetireRejection): string {
	switch (rejection.reason) {
		case "not-declared":
			return "nothing was declared under that name";
		case "not-owner":
			return `namespace "${rejection.owner}" owns it, so retire it from there`;
		case "active-subscriptions":
			return `retire its active subscriptions first, which are ${listed(rejection.activeSubscriptions)}`;
	}
}

function listed(subscriptions: readonly SubscriptionAddress[]): string {
	return subscriptions
		.map(({ name, namespace }) => `"${name}" in namespace "${namespace}"`)
		.join(", ");
}
