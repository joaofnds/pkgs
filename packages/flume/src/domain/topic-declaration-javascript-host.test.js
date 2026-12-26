import { describe, expect, it } from "bun:test";

import { TopicDeclaration } from "../adapter";
import { InvalidDeclarationError, Topic } from "../index";
import { anError } from "../test-support/an-error";
import { ordersCreatedDeclaration } from "../test-support/orders-created-declaration";

const DAY = 24 * 60 * 60_000;

describe(TopicDeclaration, () => {
	describe("retention", () => {
		it("refuses a plain object", () => {
			expect(
				() =>
					new TopicDeclaration({
						topic: new Topic("orders.created"),
						owner: "orders",
						retention: { maxAgeMs: DAY },
					}),
			).toThrow(anError(InvalidDeclarationError, { field: "topic.retention" }));
		});
	});

	describe("deduplicationWindowMs", () => {
		it.each([["a string", "2000"]])(
			"refuses a window of %s, outside its bounds of 1 second to 1 day and at most the age",
			(_, deduplicationWindowMs) => {
				expect(() =>
					ordersCreatedDeclaration({ maxAgeMs: DAY, deduplicationWindowMs }),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "topic.deduplicationWindowMs",
					}),
				);
			},
		);
	});
});
