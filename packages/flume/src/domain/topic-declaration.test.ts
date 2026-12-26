import { describe, expect, it } from "bun:test";

import { TopicDeclaration } from "../adapter";
import {
	InvalidDeclarationError,
	InvalidNameError,
	Retention,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { ordersCreatedDeclaration } from "../test-support/orders-created-declaration";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

describe(TopicDeclaration, () => {
	it("refuses an ill-formed owner", () => {
		expect(
			() =>
				new TopicDeclaration({
					topic: new Topic("orders.created"),
					owner: "Billing",
					retention: Retention.untilAcknowledged({ maxAgeMs: DAY }),
				}),
		).toThrow(anError(InvalidNameError, { kind: "namespace" }));
	});

	describe("deduplicationWindowMs", () => {
		it.each([
			["1 second", SECOND, DAY],
			["1 day", DAY, DAY],
			["the topic's age", 90 * SECOND, 90 * SECOND],
		])(
			"keeps a declared window of %s, at the edge of its bounds",
			(_, deduplicationWindowMs, maxAgeMs) => {
				expect(
					ordersCreatedDeclaration({ maxAgeMs, deduplicationWindowMs })
						.deduplicationWindowMs,
				).toBe(deduplicationWindowMs);
			},
		);

		describe("when the topic declares none", () => {
			it("is 2 minutes", () => {
				expect(
					ordersCreatedDeclaration({ maxAgeMs: DAY }).deduplicationWindowMs,
				).toBe(2 * MINUTE);
			});
		});

		describe("when it declares none and the age is under 2 minutes", () => {
			it("is the topic's age", () => {
				expect(
					ordersCreatedDeclaration({ maxAgeMs: 90 * SECOND })
						.deduplicationWindowMs,
				).toBe(90 * SECOND);
			});
		});

		describe("when it is outside its bounds of 1 second to 1 day and at most the age", () => {
			it.each([
				["just under 1 second", SECOND - 1, DAY],
				["just over 1 day", DAY + 1, 2 * DAY],
				["just over the topic's age", 90 * SECOND + 1, 90 * SECOND],
				["a fraction", 2 * SECOND + 0.5, DAY],
				["infinity", Infinity, DAY],
				["not a number", Number.NaN, DAY],
			])("refuses a window of %s", (_, deduplicationWindowMs, maxAgeMs) => {
				expect(() =>
					ordersCreatedDeclaration({ maxAgeMs, deduplicationWindowMs }),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "topic.deduplicationWindowMs",
					}),
				);
			});
		});
	});
});
