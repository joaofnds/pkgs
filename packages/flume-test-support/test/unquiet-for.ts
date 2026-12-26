import { expect } from "bun:test";

import { UnquietLedgerError } from "../src/unquiet-ledger-error";

export function unquietFor(quietFor: number) {
	return expect.objectContaining({
		constructor: UnquietLedgerError,
		quietFor,
	});
}
