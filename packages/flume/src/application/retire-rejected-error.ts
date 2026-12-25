import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { SubscriptionSource } from "./entry-source";

export type RetireRejection =
	| { readonly reason: "not-declared" }
	| { readonly reason: "not-owner"; readonly owner: string }
	| {
			readonly reason: "active-subscriptions";
			readonly activeSubscriptions: readonly SubscriptionSource[];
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
			return "no service has declared it, so check the name";
		case "not-owner":
			return `namespace "${rejection.owner}" owns it, so retire it from there`;
		case "active-subscriptions":
			return `retire its active subscriptions first, which are ${listed(rejection.activeSubscriptions)}`;
	}
}

function listed(subscriptions: readonly SubscriptionSource[]): string {
	return subscriptions
		.map(
			({ subscription, namespace }) =>
				`"${subscription}" in namespace "${namespace}"`,
		)
		.join(", ");
}
