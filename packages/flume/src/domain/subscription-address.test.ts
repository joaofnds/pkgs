import { describe, expect, it } from "bun:test";

import { SubscriptionAddress } from "../adapter";
import { InvalidNameError, NameKind, Topic } from "../index";
import { anError } from "../test-support/an-error";
import { ordersSubscription } from "../test-support/orders-subscription";

type Props = ConstructorParameters<typeof SubscriptionAddress>[0];

describe(SubscriptionAddress, () => {
	const charge: Props = {
		topic: new Topic("orders"),
		namespace: "billing",
		name: "charge",
	};

	it("has the key of the subscription it names", () => {
		const address = new SubscriptionAddress(charge);

		expect(address.key()).toBe(ordersSubscription("charge").key());
	});

	it.each<[string, Partial<Props>]>([
		["topic", { topic: new Topic("payments") }],
		["namespace", { namespace: "shipping" }],
		["name", { name: "refund" }],
	])("has a key apart from an address with another %s", (_, change) => {
		const address = new SubscriptionAddress(charge);

		const other = new SubscriptionAddress({ ...charge, ...change });

		expect(address.key()).not.toBe(other.key());
	});

	describe("when a name breaks the rule of its kind", () => {
		it.each<[NameKind, Partial<Props>]>([
			["namespace", { namespace: "Billing" }],
			["subscription", { name: "old charge" }],
		])("refuses the %s name", (kind, change) => {
			expect(() => new SubscriptionAddress({ ...charge, ...change })).toThrow(
				anError(InvalidNameError, { kind }),
			);
		});
	});
});
