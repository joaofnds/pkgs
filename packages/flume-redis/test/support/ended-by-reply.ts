import { expect } from "bun:test";

import { ConsumerFailureReason } from "@joaofnds/flume";

import { errorReply } from "./error-reply";

export function endedByReply(reason: ConsumerFailureReason, code: string) {
	return expect.objectContaining({
		status: "terminal",
		reason,
		cause: errorReply(code),
	});
}
