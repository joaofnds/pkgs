import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidDeclarationError,
	InvalidNameError,
	NameKind,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RecordingHandler } from "../testing/recording-handler";
import {
	DEFAULT_HANDLER_DEADLINE_MS,
	DEFAULT_LEASE_MS,
	DEFAULT_PARKING_AGE_MS,
} from "./subscription";

describe(Subscription, () => {
	it.each<[NameKind, { readonly namespace: string; readonly name: string }]>([
		["subscription", { namespace: "billing", name: "charge_card" }],
		["namespace", { namespace: "Billing", name: "charge" }],
	])("refuses an ill-formed %s name", (kind, names) => {
		expect(
			() =>
				new Subscription({
					topic: new Topic("orders"),
					...names,
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Competing,
				}),
		).toThrow(anError(InvalidNameError, { kind }));
	});

	describe("key", () => {
		it("matches another subscription with the same topic and name", () => {
			expect(billingSubscription({ topic: "t", name: "n" }).key()).toBe(
				billingSubscription({ topic: "t", name: "n" }).key(),
			);
		});

		it("does not collide across a separator-ambiguous boundary", () => {
			expect(billingSubscription({ topic: "a", name: "b.c" }).key()).not.toBe(
				billingSubscription({ topic: "a.b", name: "c" }).key(),
			);
		});

		describe("when the name differs", () => {
			it("differs", () => {
				expect(billingSubscription({ topic: "t", name: "a" }).key()).not.toBe(
					billingSubscription({ topic: "t", name: "b" }).key(),
				);
			});
		});

		describe("when the topic differs", () => {
			it("differs", () => {
				expect(billingSubscription({ topic: "a", name: "n" }).key()).not.toBe(
					billingSubscription({ topic: "b", name: "n" }).key(),
				);
			});
		});
	});

	describe("from", () => {
		it("keeps a retained start", () => {
			expect(ordersSubscription("archive", { from: "retained" }).from).toBe(
				"retained",
			);
		});

		describe("when no start is given", () => {
			it("starts at new events", () => {
				expect(
					billingSubscription({ topic: "audit", name: "archive" }).from,
				).toBe("new");
			});
		});
	});

	describe("lease", () => {
		it("holds a delivery for 30 seconds by default", () => {
			expect(DEFAULT_LEASE_MS).toBe(30_000);
		});

		it.each([5_000, 300_000])("keeps a declared lease of %p ms", (leaseMs) => {
			expect(ordersSubscription("charge", { leaseMs }).leaseMs).toBe(leaseMs);
		});

		it.each([
			["below 5 seconds", 4_999],
			["above 5 minutes", 300_001],
			["a fraction", 5_000.5],
			["not a number", Number.NaN],
		])("refuses a lease %s", (_, leaseMs) => {
			expect(() => ordersSubscription("charge", { leaseMs })).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.leaseMs",
					requirement: "an integer from 5000 through 300000 ms",
				}),
			);
		});

		describe("when none is declared", () => {
			it("takes the default lease", () => {
				expect(ordersSubscription("charge").leaseMs).toBe(DEFAULT_LEASE_MS);
			});
		});
	});

	describe("handler deadline", () => {
		it("ends a handler at 5 minutes by default", () => {
			expect(DEFAULT_HANDLER_DEADLINE_MS).toBe(300_000);
		});

		it.each([1, 3_600_000])(
			"keeps a declared deadline of %p ms, up to the most of 1 hour",
			(ms) => {
				expect(
					ordersSubscription("charge", { handlerDeadlineMs: ms })
						.handlerDeadlineMs,
				).toBe(ms);
			},
		);

		it.each([
			["of 0", 0],
			["above 1 hour", 3_600_001],
			["a fraction", 1.5],
			["not a number", Number.NaN],
		])("refuses a deadline %s", (_, ms) => {
			expect(() =>
				ordersSubscription("charge", { handlerDeadlineMs: ms }),
			).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.handlerDeadlineMs",
					requirement: "an integer from 1 through 3600000 ms",
				}),
			);
		});

		describe("when none is declared", () => {
			it("takes the default deadline", () => {
				expect(ordersSubscription("charge").handlerDeadlineMs).toBe(
					DEFAULT_HANDLER_DEADLINE_MS,
				);
			});
		});
	});

	describe("parking age", () => {
		it("keeps a parked message 14 days by default", () => {
			expect(DEFAULT_PARKING_AGE_MS).toBe(14 * 24 * 3_600_000);
		});

		it.each([3_600_000, 365 * 24 * 3_600_000])(
			"keeps a declared parking age of %p ms",
			(ms) => {
				expect(
					ordersSubscription("charge", { parkingAgeMs: ms }).parkingAgeMs,
				).toBe(ms);
			},
		);

		it.each([
			["below 1 hour", 3_599_999],
			["above 365 days", 365 * 24 * 3_600_000 + 1],
			["a fraction", 3_600_000.5],
			["not a number", Number.NaN],
		])("refuses a parking age %s", (_, ms) => {
			expect(() => ordersSubscription("charge", { parkingAgeMs: ms })).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.parkingAgeMs",
					requirement: "an integer from 3600000 through 31536000000 ms",
				}),
			);
		});

		describe("when none is declared", () => {
			it("takes the default parking age", () => {
				expect(ordersSubscription("charge").parkingAgeMs).toBe(
					DEFAULT_PARKING_AGE_MS,
				);
			});
		});
	});

	describe("slots", () => {
		it("keeps a single slot", () => {
			expect(
				billingSubscription({ topic: "orders", name: "charge", slots: 1 })
					.slots,
			).toBe(1);
		});

		it.each([
			["0", 0],
			["a fraction", 1.5],
			["infinity", Infinity],
			["not a number", Number.NaN],
		])("refuses %s slots", (_, slots) => {
			expect(() =>
				billingSubscription({ topic: "orders", name: "charge", slots }),
			).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.slots",
				}),
			);
		});

		describe("when none are given", () => {
			it("runs 4 handlers at once", () => {
				expect(
					billingSubscription({ topic: "orders", name: "charge" }).slots,
				).toBe(4);
			});
		});
	});
});
