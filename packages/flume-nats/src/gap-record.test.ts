import { describe, expect, it } from "bun:test";
import { gapRecordOf, lossRecordOf } from "./gap-record";
import { GapRecordInvalidError } from "./gap-record-invalid-error";
import { StubRecordMessage } from "./test-support/stub-record-message";

describe(lossRecordOf, () => {
	describe("when it is not JSON", () => {
		it("refuses it with the parser's error as the cause", () => {
			const message = new StubRecordMessage("{");

			expect(() => lossRecordOf(message)).toThrow(
				expect.objectContaining({
					name: "GapRecordInvalidError",
					subject: message.subject,
					cause: expect.any(SyntaxError),
				}),
			);
		});
	});
});

describe(gapRecordOf, () => {
	const total = { neverDelivered: 0, removedWhilePending: 0, unknown: 0 };

	it.each([
		{ purges: "the topic", intent: { purgeBelow: 0, counts: {} } },
		{
			purges: "a parking",
			intent: { purgeBelow: 1, counts: {}, parkings: { charge: 0 } },
		},
	])("refuses an intent to purge $purges below sequence 0", ({ intent }) => {
		const message = new StubRecordMessage(
			JSON.stringify({ totals: { charge: total }, intent }),
		);

		expect(() => gapRecordOf(message)).toThrow(GapRecordInvalidError);
	});

	describe("when it is not JSON", () => {
		it("refuses it with the parser's error as the cause", () => {
			const message = new StubRecordMessage("{");

			expect(() => gapRecordOf(message)).toThrow(
				expect.objectContaining({
					name: "GapRecordInvalidError",
					subject: message.subject,
					cause: expect.any(SyntaxError),
				}),
			);
		});
	});
});
