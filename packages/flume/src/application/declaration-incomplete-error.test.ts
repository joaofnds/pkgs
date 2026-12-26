import { describe, expect, it } from "bun:test";

import { DeclarationIncompleteError } from "../index";

describe(DeclarationIncompleteError, () => {
	it("says what each target it left undeclared is, and how to create one again", () => {
		const error = new DeclarationIncompleteError([
			{ topic: "orders", reason: "retired" },
			{ topic: "orders", subscription: "charge", reason: "lost" },
		]);

		expect(error.message).toBe(
			'declare() declared every target it could, and left these undeclared: topic "orders" was retired, subscription "charge" or its topic "orders" is gone from the server. To create one that was retired or is gone again, empty, name it in the recreate option. The service that owns a topic recreates it first, then its subscriptions can come back.',
		);
	});

	it("offers no recreate for a target whose record entry it cannot read", () => {
		const error = new DeclarationIncompleteError([
			{ topic: "orders", reason: "unsupported-record-version" },
			{ topic: "invoices", reason: "invalid-record" },
		]);

		expect(error.message).toBe(
			'declare() declared every target it could, and left these undeclared: topic "orders" has a record entry that a newer version of flume wrote, topic "invoices" has a damaged record entry.',
		);
	});
});
