import { describe, expect, it } from "bun:test";
import { gapRecordOf, lossRecordOf } from "./gap-record";
import { StubRecordMessage } from "./test-support/stub-record-message";

describe.each([
	["gap record", gapRecordOf],
	["loss record", lossRecordOf],
])("a %s that is not JSON", (_, read) => {
	it("is refused with the parser's error as the cause", () => {
		const message = new StubRecordMessage("{");

		expect(() => read(message)).toThrow(
			expect.objectContaining({
				name: "GapRecordInvalidError",
				subject: message.subject,
				cause: expect.any(SyntaxError),
			}),
		);
	});
});
