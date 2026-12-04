import { describe, expect, it } from "bun:test";
import {
	DeliveryBackoff,
	DeliveryMode,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	NameKind,
	RetryPolicy,
	Subscription,
	SubscriptionStart,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { RecordingHandler } from "../testing/recording-handler";

describe(Subscription, () => {
	function subscription(
		topicName: string,
		name: string,
		slots?: number,
	): Subscription {
		return new Subscription({
			topic: new Topic(topicName),
			namespace: "billing",
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
			slots,
		});
	}

	describe("key", () => {
		it("matches another subscription with the same topic and name", () => {
			expect(subscription("t", "n").key()).toBe(subscription("t", "n").key());
		});

		it("differs when the name differs", () => {
			expect(subscription("t", "a").key()).not.toBe(
				subscription("t", "b").key(),
			);
		});

		it("differs when the topic differs", () => {
			expect(subscription("a", "n").key()).not.toBe(
				subscription("b", "n").key(),
			);
		});

		it("does not collide across a separator-ambiguous boundary", () => {
			expect(subscription("a", "b.c").key()).not.toBe(
				subscription("a.b", "c").key(),
			);
		});
	});

	it("keeps a function backoff hook", () => {
		const backoff: DeliveryBackoff = () => 10;

		const sub = new Subscription({
			topic: new Topic("t"),
			namespace: "billing",
			name: "n",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
			backoff,
		});

		expect(sub.backoff).toBe(backoff);
	});

	it.each<[NameKind, { namespace: string; name: string }]>([
		["subscription", { namespace: "billing", name: "charge_card" }],
		["namespace", { namespace: "Billing", name: "charge" }],
	])("refuses an ill-formed %s name", (kind, names) => {
		const construct = () =>
			new Subscription({
				topic: new Topic("orders"),
				...names,
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
			});

		expect(construct).toThrow(anError(InvalidNameError, { kind }));
	});

	describe("from", () => {
		function startingFrom(from: SubscriptionStart): Subscription {
			return new Subscription({
				topic: new Topic("audit"),
				namespace: "billing",
				name: "archive",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
				from,
			});
		}

		it("starts at new events when no start is given", () => {
			expect(subscription("audit", "archive").from).toBe("new");
		});

		it("keeps a retained start", () => {
			expect(startingFrom("retained").from).toBe("retained");
		});
	});

	describe("slots", () => {
		it("runs 4 handlers at once when none are given, doc-79's default", () => {
			expect(subscription("orders", "charge").slots).toBe(4);
		});

		it("keeps a single slot", () => {
			expect(subscription("orders", "charge", 1).slots).toBe(1);
		});

		it.each([
			["0", 0],
			["a fraction", 1.5],
			["infinity", Infinity],
			["not a number", Number.NaN],
		])("refuses %s slots", (_, slots) => {
			expect(() => subscription("orders", "charge", slots)).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "subscription.slots",
				}),
			);
		});
	});
});
