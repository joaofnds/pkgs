import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidDeclarationError,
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
import {
	DEFAULT_HANDLER_DEADLINE_MS,
	DEFAULT_LEASE_MS,
	DEFAULT_PARKING_AGE_MS,
} from "./subscription";

describe(Subscription, () => {
	function subscription({
		topic,
		name,
		slots,
	}: {
		readonly topic: string;
		readonly name: string;
		readonly slots?: number;
	}): Subscription {
		return new Subscription({
			topic: new Topic(topic),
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
			expect(subscription({ topic: "t", name: "n" }).key()).toBe(
				subscription({ topic: "t", name: "n" }).key(),
			);
		});

		it("differs when the name differs", () => {
			expect(subscription({ topic: "t", name: "a" }).key()).not.toBe(
				subscription({ topic: "t", name: "b" }).key(),
			);
		});

		it("differs when the topic differs", () => {
			expect(subscription({ topic: "a", name: "n" }).key()).not.toBe(
				subscription({ topic: "b", name: "n" }).key(),
			);
		});

		it("does not collide across a separator-ambiguous boundary", () => {
			expect(subscription({ topic: "a", name: "b.c" }).key()).not.toBe(
				subscription({ topic: "a.b", name: "c" }).key(),
			);
		});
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
			expect(subscription({ topic: "audit", name: "archive" }).from).toBe(
				"new",
			);
		});

		it("keeps a retained start", () => {
			expect(startingFrom("retained").from).toBe("retained");
		});
	});

	describe("lease", () => {
		function leased(leaseMs?: number): Subscription {
			return new Subscription({
				topic: new Topic("orders"),
				namespace: "billing",
				name: "charge",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
				leaseMs,
			});
		}

		it("holds a delivery for 30 seconds by default, doc-79's default", () => {
			expect(DEFAULT_LEASE_MS).toBe(30_000);
		});

		it("takes the default lease when none is declared", () => {
			expect(leased().leaseMs).toBe(DEFAULT_LEASE_MS);
		});

		it.each([5_000, 300_000])("keeps a declared lease of %p ms", (leaseMs) => {
			expect(leased(leaseMs).leaseMs).toBe(leaseMs);
		});

		it.each([
			["below 5 seconds", 4_999],
			["above 5 minutes", 300_001],
			["a fraction", 5_000.5],
			["not a number", Number.NaN],
		])("refuses a lease %s", (_, leaseMs) => {
			expect(() => leased(leaseMs)).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.leaseMs",
					requirement: "an integer from 5000 through 300000 ms",
				}),
			);
		});
	});

	describe("handler deadline", () => {
		function bounded(handlerDeadlineMs?: number): Subscription {
			return new Subscription({
				topic: new Topic("orders"),
				namespace: "billing",
				name: "charge",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
				handlerDeadlineMs,
			});
		}

		it("ends a handler at 5 minutes by default, doc-79's default", () => {
			expect(DEFAULT_HANDLER_DEADLINE_MS).toBe(300_000);
		});

		it("takes the default deadline when none is declared", () => {
			expect(bounded().handlerDeadlineMs).toBe(DEFAULT_HANDLER_DEADLINE_MS);
		});

		it.each([1, 3_600_000])(
			"keeps a declared deadline of %p ms, doc-79 allowing at most 1 hour",
			(ms) => {
				expect(bounded(ms).handlerDeadlineMs).toBe(ms);
			},
		);

		it.each([
			["of 0", 0],
			["above 1 hour", 3_600_001],
			["a fraction", 1.5],
			["not a number", Number.NaN],
		])("refuses a deadline %s", (_, ms) => {
			expect(() => bounded(ms)).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.handlerDeadlineMs",
					requirement: "an integer from 1 through 3600000 ms",
				}),
			);
		});
	});

	describe("parking age", () => {
		function parkedFor(parkingAgeMs?: number): Subscription {
			return new Subscription({
				topic: new Topic("orders"),
				namespace: "billing",
				name: "charge",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
				parkingAgeMs,
			});
		}

		it("keeps a parked message 14 days by default, doc-79's default", () => {
			expect(DEFAULT_PARKING_AGE_MS).toBe(14 * 24 * 3_600_000);
		});

		it("takes the default parking age when none is declared", () => {
			expect(parkedFor().parkingAgeMs).toBe(DEFAULT_PARKING_AGE_MS);
		});

		it.each([3_600_000, 365 * 24 * 3_600_000])(
			"keeps a declared parking age of %p ms",
			(ms) => {
				expect(parkedFor(ms).parkingAgeMs).toBe(ms);
			},
		);

		it.each([
			["below 1 hour", 3_599_999],
			["above 365 days", 365 * 24 * 3_600_000 + 1],
			["a fraction", 3_600_000.5],
			["not a number", Number.NaN],
		])("refuses a parking age %s", (_, ms) => {
			expect(() => parkedFor(ms)).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.parkingAgeMs",
					requirement: "an integer from 3600000 through 31536000000 ms",
				}),
			);
		});
	});

	describe("slots", () => {
		it("runs 4 handlers at once when none are given, doc-79's default", () => {
			expect(subscription({ topic: "orders", name: "charge" }).slots).toBe(4);
		});

		it("keeps a single slot", () => {
			expect(
				subscription({ topic: "orders", name: "charge", slots: 1 }).slots,
			).toBe(1);
		});

		it.each([
			["0", 0],
			["a fraction", 1.5],
			["infinity", Infinity],
			["not a number", Number.NaN],
		])("refuses %s slots", (_, slots) => {
			expect(() =>
				subscription({ topic: "orders", name: "charge", slots: slots }),
			).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "subscription.slots",
				}),
			);
		});
	});
});
