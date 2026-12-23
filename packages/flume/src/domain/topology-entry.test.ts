import { describe, expect, it } from "bun:test";
import { Retention, TopicEntry, TopologyEntry } from "../index";
import { anError } from "../test-support/an-error";
import { decodedEntry } from "../test-support/decoded-entry";
import { jsonBytes } from "../test-support/json-bytes";
import { ordersCreatedDeclaration } from "../test-support/orders-created-declaration";
import { storedEntry } from "../test-support/stored-entry";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { UnsupportedRecordVersionError } from "./unsupported-record-version-error";

const DECLARED_AT = 1_780_000_000_000;
const MINUTE_MS = 60_000;

describe(TopologyEntry, () => {
	const settings = {
		strategy: "untilAcknowledged",
		maxAgeMs: MINUTE_MS,
		deduplicationWindowMs: MINUTE_MS,
	} as const;

	it.each([
		["negative", -1],
		["a fraction", DECLARED_AT + 0.5],
		["not a number", Number.NaN],
	])("refuses a first-declared server time that is %s", (_, declaredAt) => {
		const declaration = ordersCreatedDeclaration({
			maxAgeMs: Retention.DEFAULT.maxAgeMs,
		});

		expect(() => TopicEntry.of(declaration, declaredAt)).toThrow(RangeError);
	});

	describe("retire", () => {
		it("records the entry as retired with its owner, first-declared time and settings", () => {
			const entry = TopicEntry.of(
				ordersCreatedDeclaration({ maxAgeMs: 3_600_000 }),
				DECLARED_AT,
			);

			const retired = entry.retire();

			expect(decodedEntry(retired)).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: DECLARED_AT,
				state: "retired",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});
	});

	describe("reconciledTo", () => {
		it("keeps a retired entry retired", () => {
			const declaration = ordersCreatedDeclaration({ maxAgeMs: 3_600_000 });
			const retired = TopicEntry.of(declaration, DECLARED_AT).retire();

			const reconciled = retired.reconciledTo(
				TopicEntry.settingsOf(declaration),
			);

			expect(reconciled.state).toBe("retired");
		});
	});

	describe("decode", () => {
		describe("when a later release added fields", () => {
			const later = storedEntry(
				{ ...settings, hint: 1 },
				{ note: "added by a later release" },
			);

			it("ignores them", () => {
				const read = TopicEntry.decode(later);

				expect(read).toMatchObject({
					owner: "billing",
					declaredAt: 1,
					state: "active",
				});
				expect(read.settings).toEqual(settings);
			});

			describe("when it retires the entry", () => {
				it("keeps them", () => {
					const retired = TopicEntry.decode(later).retire();

					expect(decodedEntry(retired)).toEqual({
						version: 1,
						owner: "billing",
						declaredAt: 1,
						state: "retired",
						note: "added by a later release",
						settings: { ...settings, hint: 1 },
					});
				});
			});

			describe("when it reconciles the entry to a declaration", () => {
				it("keeps them", () => {
					const declared = TopicEntry.settingsOf(
						ordersCreatedDeclaration({ maxAgeMs: 2 * MINUTE_MS }),
					);

					const reconciled = TopicEntry.decode(later).reconciledTo(declared);

					expect(decodedEntry(reconciled)).toEqual({
						version: 1,
						owner: "billing",
						declaredAt: 1,
						state: "active",
						note: "added by a later release",
						settings: {
							strategy: "untilAcknowledged",
							maxAgeMs: 2 * MINUTE_MS,
							deduplicationWindowMs: 2 * MINUTE_MS,
							hint: 1,
						},
					});
				});
			});
		});

		describe("when the bytes are not an entry it can read", () => {
			it.each([
				{
					field: "encoding",
					given: "an owner that is not UTF-8",
					bytes: new Uint8Array([
						...utf8Bytes('{"owner":"'),
						0xff,
						...utf8Bytes('"}'),
					]),
				},
				{
					field: "encoding",
					given: "text that is not JSON",
					bytes: utf8Bytes("{"),
				},
				{ field: "entry", given: "a JSON array", bytes: jsonBytes([]) },
				{
					field: "version",
					given: "no version",
					bytes: storedEntry(settings, { version: undefined }),
				},
				{
					field: "version",
					given: "a version that is text",
					bytes: storedEntry(settings, { version: "1" }),
				},
				{
					field: "version",
					given: "version 0",
					bytes: storedEntry(settings, { version: 0 }),
				},
				{
					field: "owner",
					given: "no owner",
					bytes: storedEntry(settings, { owner: undefined }),
				},
				{
					field: "owner",
					given: "an owner that is not a namespace name",
					bytes: storedEntry(settings, { owner: "Billing" }),
				},
				{
					field: "declaredAt",
					given: "a declaredAt that is text",
					bytes: storedEntry(settings, { declaredAt: "1" }),
				},
				{
					field: "declaredAt",
					given: "a negative declaredAt",
					bytes: storedEntry(settings, { declaredAt: -1 }),
				},
				{
					field: "declaredAt",
					given: "a declaredAt that is a fraction",
					bytes: storedEntry(settings, { declaredAt: 1.5 }),
				},
				{
					field: "state",
					given: "no state",
					bytes: storedEntry(settings, { state: undefined }),
				},
				{
					field: "state",
					given: "a state it does not know",
					bytes: storedEntry(settings, { state: "deleted" }),
				},
				{
					field: "settings",
					given: "no settings",
					bytes: storedEntry(undefined),
				},
			])("refuses it as an invalid $field given $given", ({ field, bytes }) => {
				expect(() => TopicEntry.decode(bytes)).toThrow(
					anError(InvalidRecordEntryError, { field }),
				);
			});

			it("refuses a version it does not support, whatever the entry holds", () => {
				const bytes = jsonBytes({ version: 2, layout: "unknown to version 1" });

				expect(() => TopicEntry.decode(bytes)).toThrow(
					anError(UnsupportedRecordVersionError, { version: 2 }),
				);
			});
		});
	});
});
