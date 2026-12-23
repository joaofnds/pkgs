import { describe, expect, it } from "bun:test";
import { InvalidDeclarationError, Topic, TopicDeclaration } from "../index";
import { anError } from "../test-support/an-error";
import { ordersCreatedDeclaration } from "../test-support/orders-created-declaration";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

describe(TopicDeclaration, () => {
	describe("retention", () => {
		it("names both ways to build one when it refuses a plain object", () => {
			const retention = { maxAgeMs: DAY } as never;

			const declare = () =>
				new TopicDeclaration({
					topic: new Topic("orders.created"),
					owner: "orders",
					retention,
				});

			expect(declare).toThrow(
				new InvalidDeclarationError({
					field: "retention",
					requirement:
						"a Retention built by Retention.untilAcknowledged or Retention.window",
				}),
			);
		});
	});

	describe("deduplicationWindowMs", () => {
		it("is 2 minutes when the topic declares none", () => {
			expect(
				ordersCreatedDeclaration({ maxAgeMs: DAY }).deduplicationWindowMs,
			).toBe(2 * MINUTE);
		});

		it("is the topic's age when it declares none and the age is under 2 minutes", () => {
			expect(
				ordersCreatedDeclaration({ maxAgeMs: 90 * SECOND })
					.deduplicationWindowMs,
			).toBe(90 * SECOND);
		});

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

		it.each([
			["just under 1 second", SECOND - 1, DAY],
			["just over 1 day", DAY + 1, 2 * DAY],
			["just over the topic's age", 90 * SECOND + 1, 90 * SECOND],
			["a fraction", 2 * SECOND + 0.5, DAY],
			["infinity", Infinity, DAY],
			["not a number", Number.NaN, DAY],
		])(
			"refuses a window of %s, outside its bounds of 1 second to 1 day and at most the age",
			(_, deduplicationWindowMs, maxAgeMs) => {
				expect(() =>
					ordersCreatedDeclaration({ maxAgeMs, deduplicationWindowMs }),
				).toThrow(
					anError(InvalidDeclarationError, { field: "deduplicationWindowMs" }),
				);
			},
		);
	});
});
