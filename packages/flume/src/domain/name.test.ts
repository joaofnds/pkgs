import { describe, expect, it } from "bun:test";

import { InvalidNameError } from "../index";
import { anError } from "../test-support/an-error";
import { validateName } from "./name";
import { NameKind } from "./name-kind";

describe(validateName, () => {
	it.each<[NameKind, string]>([
		["topic", "orders"],
		["topic", "orders.created-v2"],
		["topic", "0"],
		["topic", "a".repeat(128)],
		["namespace", "a".repeat(64)],
		["subscription", "a".repeat(64)],
	])("accepts the %s name %p", (kind, name) => {
		expect(() => validateName(name, kind)).not.toThrow();
	});

	describe("when a name breaks the rule of its kind", () => {
		it.each<[NameKind, unknown, string]>([
			[
				"topic",
				"User.Created",
				'"User.Created" is not a topic name: it must be 1 to 128 lowercase letters, digits and hyphens, in segments joined by single dots',
			],
			[
				"subscription",
				"a".repeat(65),
				`"${"a".repeat(64)}…" (65 characters) is not a subscription name: it must be 1 to 64 lowercase letters, digits and hyphens, in segments joined by single dots`,
			],
			[
				"namespace",
				undefined,
				"undefined is not a namespace name: it must be 1 to 64 lowercase letters, digits and hyphens, in segments joined by single dots",
			],
			[
				"topic",
				{ topic: "orders" },
				"a value of type object is not a topic name: it must be 1 to 128 lowercase letters, digits and hyphens, in segments joined by single dots",
			],
		])("says which %s name it refuses for %p", (kind, name, message) => {
			expect(() => validateName(name, kind)).toThrow(
				anError(InvalidNameError, { message }),
			);
		});

		it.each<[NameKind, unknown]>([
			["topic", "Orders"],
			["topic", "orders:created"],
			["topic", "orders{created"],
			["topic", "orders}created"],
			["topic", "orders_created"],
			["topic", ".orders"],
			["topic", "orders."],
			["topic", "orders..created"],
			["topic", "orders created"],
			["topic", ""],
			["topic", 7],
			["topic", "a".repeat(129)],
			["namespace", "Billing"],
			["namespace", "billing:eu"],
			["namespace", "a".repeat(65)],
			["subscription", "charge_card"],
			["subscription", "a".repeat(65)],
		])("refuses the %s name %p", (kind, name) => {
			expect(() => validateName(name, kind)).toThrow(
				anError(InvalidNameError, { kind, value: name }),
			);
		});
	});
});
