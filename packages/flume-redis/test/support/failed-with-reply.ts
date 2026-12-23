import { expect } from "bun:test";
import { errorReply } from "./error-reply";

export function failedWithReply(code: string) {
	return expect.objectContaining({
		status: "terminal",
		reason: "failed",
		cause: errorReply(code),
	});
}
