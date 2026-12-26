import { expect } from "bun:test";

import { PublishUndecidedError } from "../publish-undecided-error";

export function undecided(cause: unknown): PublishUndecidedError {
	return expect.objectContaining({
		constructor: PublishUndecidedError,
		cause,
	});
}
