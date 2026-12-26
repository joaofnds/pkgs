import { expect } from "bun:test";

import { SimpleError } from "redis";

export function errorReply(code: string): unknown {
	return expect.objectContaining({
		constructor: SimpleError,
		message: expect.stringMatching(new RegExp(`^${code} `)),
	});
}
