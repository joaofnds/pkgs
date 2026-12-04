import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidNameError,
	NameKind,
	RetryPolicy,
	Subscription,
	SubscriptionAddress,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { RecordingHandler } from "../testing/recording-handler";

type Props = ConstructorParameters<typeof SubscriptionAddress>[0];

describe(SubscriptionAddress, () => {
	const charge: Props = {
		topic: new Topic("orders"),
		namespace: "billing",
		name: "charge",
	};

	it("has the key of the subscription it names", () => {
		const subscription = new Subscription({
			...charge,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});

		const address = new SubscriptionAddress(charge);

		expect(address.key()).toBe(subscription.key());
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

	it.each<[NameKind, Partial<Props>]>([
		["namespace", { namespace: "Billing" }],
		["subscription", { name: "old charge" }],
	])("refuses an invalid %s name", (kind, change) => {
		const construct = () => new SubscriptionAddress({ ...charge, ...change });

		expect(construct).toThrow(anError(InvalidNameError, { kind }));
	});
});
