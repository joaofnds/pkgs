import { describe, expect, it } from "bun:test";
import {
	InvalidDeclarationError,
	Retention,
	Topic,
	TopicDeclaration,
} from "../index";
import { anError } from "../test-support/an-error";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

function declaration(props: {
	maxAgeMs: number;
	deduplicationWindowMs?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.untilAcknowledged({ maxAgeMs: props.maxAgeMs }),
		deduplicationWindowMs: props.deduplicationWindowMs,
	});
}

describe(TopicDeclaration, () => {
	describe("deduplicationWindowMs", () => {
		it("is 2 minutes when the topic declares none", () => {
			expect(declaration({ maxAgeMs: DAY }).deduplicationWindowMs).toBe(
				2 * MINUTE,
			);
		});

		it("is the topic's age when it declares none and the age is under 2 minutes", () => {
			expect(declaration({ maxAgeMs: 90 * SECOND }).deduplicationWindowMs).toBe(
				90 * SECOND,
			);
		});

		it.each([
			["1 second", SECOND, DAY],
			["1 day", DAY, DAY],
			["the topic's age", 90 * SECOND, 90 * SECOND],
		])(
			"keeps a declared window of %s, at the edge of doc-79's bounds",
			(_, deduplicationWindowMs, maxAgeMs) => {
				expect(
					declaration({ maxAgeMs, deduplicationWindowMs })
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
			["a string", "2000" as never, DAY],
		])(
			"refuses a window of %s, outside doc-79's bounds of 1 second to 1 day and at most the age",
			(_, deduplicationWindowMs, maxAgeMs) => {
				expect(() => declaration({ maxAgeMs, deduplicationWindowMs })).toThrow(
					anError(InvalidDeclarationError, { field: "deduplicationWindowMs" }),
				);
			},
		);
	});
});
