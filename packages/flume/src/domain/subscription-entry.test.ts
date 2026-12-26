import { describe, expect, it } from "bun:test";

import { SubscriptionEntry } from "../adapter";
import { DeliveryMode } from "../index";
import { anError } from "../test-support/an-error";
import { decodedEntry } from "../test-support/decoded-entry";
import { ordersSubscription } from "../test-support/orders-subscription";
import { storedEntry } from "../test-support/stored-entry";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { DEFAULT_PARKING_AGE_MS } from "./subscription";
import { TopologyMismatchError } from "./topology-mismatch-error";

const DECLARED_AT = 1_780_000_000_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

describe(SubscriptionEntry, () => {
	const settings = {
		delivery: DeliveryMode.Competing,
		leaseMs: 30_000,
		maxAttempts: 3,
		parkingAgeMs: HOUR_MS,
	} as const;

	describe("of", () => {
		it("records the namespace as owner and the flume-enforced settings", () => {
			const subscription = ordersSubscription("charge", { maxAttempts: 3 });

			const entry = SubscriptionEntry.of(subscription, DECLARED_AT);

			expect(decodedEntry(entry)).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: DECLARED_AT,
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 3,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
		});
	});

	describe("reconciledTo", () => {
		it("refuses another delivery, naming the subscription", () => {
			const recorded = SubscriptionEntry.of(
				ordersSubscription("charge", { delivery: DeliveryMode.Competing }),
				DECLARED_AT,
			);
			const declared = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});

			expect(() => recorded.reconciledTo(declared)).toThrow(
				anError(TopologyMismatchError, {
					field: "subscription.delivery",
					requirement:
						'competing for subscription "charge" on topic "orders", as its record entry holds, since competing and broadcast positions are different broker resources',
				}),
			);
		});
	});

	describe("decode", () => {
		it.each([DeliveryMode.Competing, DeliveryMode.Broadcast])(
			"reads back the entry of a %s subscription it encoded",
			(delivery) => {
				const entry = SubscriptionEntry.of(
					ordersSubscription("charge", { delivery }),
					DECLARED_AT,
				);

				expect(SubscriptionEntry.decode(entry.encode())).toEqual(entry);
			},
		);

		it("reads back a retired entry it encoded", () => {
			const retired = SubscriptionEntry.of(
				ordersSubscription("charge"),
				DECLARED_AT,
			).retire();

			expect(SubscriptionEntry.decode(retired.encode())).toEqual(retired);
		});

		it.each([
			["1 attempt", { ...settings, maxAttempts: 1 }],
			["20 attempts", { ...settings, maxAttempts: 20 }],
			["a lease of 5 seconds", { ...settings, leaseMs: 5_000 }],
			["a lease of 5 minutes", { ...settings, leaseMs: 300_000 }],
			["a parking age of 1 hour", { ...settings, parkingAgeMs: HOUR_MS }],
			[
				"a parking age of 365 days",
				{ ...settings, parkingAgeMs: 365 * DAY_MS },
			],
		])("reads %s, at the edge of its bounds", (_, stored) => {
			expect(SubscriptionEntry.decode(storedEntry(stored)).settings).toEqual(
				stored,
			);
		});

		describe("when a stored setting breaks its rule", () => {
			it.each([
				["a delivery it does not know", { ...settings, delivery: "fanout" }],
				["a leaseMs that is text", { ...settings, leaseMs: "1" }],
				["a maxAttempts that is text", { ...settings, maxAttempts: "1" }],
				["no parkingAgeMs", { ...settings, parkingAgeMs: undefined }],
				["0 attempts", { ...settings, maxAttempts: 0 }],
				["21 attempts", { ...settings, maxAttempts: 21 }],
				["a lease just under 5 seconds", { ...settings, leaseMs: 4_999 }],
				["a lease just over 5 minutes", { ...settings, leaseMs: 300_001 }],
				[
					"a parking age just under 1 hour",
					{ ...settings, parkingAgeMs: HOUR_MS - 1 },
				],
				[
					"a parking age just over 365 days",
					{ ...settings, parkingAgeMs: 365 * DAY_MS + 1 },
				],
				[
					"a topic's settings",
					{
						strategy: "untilAcknowledged",
						maxAgeMs: 60_000,
						deduplicationWindowMs: 60_000,
					},
				],
			])("refuses settings holding %s", (_, stored) => {
				expect(() => SubscriptionEntry.decode(storedEntry(stored))).toThrow(
					anError(InvalidRecordEntryError, { field: "settings" }),
				);
			});
		});
	});
});
