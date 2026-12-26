import { describe, expect, it } from "bun:test";

import { TopicDeclaration, TopicEntry } from "../adapter";
import { Retention, Topic } from "../index";
import { anError } from "../test-support/an-error";
import { decodedEntry } from "../test-support/decoded-entry";
import { limitedTopic } from "../test-support/limited-topic";
import { ordersCreatedDeclaration } from "../test-support/orders-created-declaration";
import { storedEntry } from "../test-support/stored-entry";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { TopologyMismatchError } from "./topology-mismatch-error";

const DECLARED_AT = 1_780_000_000_000;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

describe(TopicEntry, () => {
	const settings = {
		strategy: "untilAcknowledged",
		maxAgeMs: MINUTE_MS,
		deduplicationWindowMs: MINUTE_MS,
	} as const;

	describe("of", () => {
		it("records the owner, the first-declared server time and the retention", () => {
			const declaration = ordersCreatedDeclaration({ maxAgeMs: 3_600_000 });

			const entry = TopicEntry.of(declaration, DECLARED_AT);

			expect(decodedEntry(entry)).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: DECLARED_AT,
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it("records the declared maxEntries and maxBytes with the retention", () => {
			const declaration = limitedTopic({ maxEntries: 10, maxBytes: 1_024 });

			const entry = TopicEntry.of(declaration, DECLARED_AT);

			expect(entry.settings).toEqual({
				strategy: "window",
				maxAgeMs: 3_600_000,
				deduplicationWindowMs: 120_000,
				maxEntries: 10,
				maxBytes: 1_024,
			});
		});

		it("records the declared deduplication window with the retention", () => {
			const declaration = ordersCreatedDeclaration({
				maxAgeMs: 3_600_000,
				deduplicationWindowMs: 300_000,
			});

			const entry = TopicEntry.of(declaration, DECLARED_AT);

			expect(entry.settings).toEqual({
				strategy: "untilAcknowledged",
				maxAgeMs: 3_600_000,
				deduplicationWindowMs: 300_000,
			});
		});
	});

	describe("declarationOf", () => {
		const topic = new Topic("orders.created");

		it.each([
			Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			Retention.window({
				maxAgeMs: 3_600_000,
				maxEntries: 10,
				maxBytes: 1_024,
			}),
		])(
			"returns the declaration an entry with $strategy was recorded from",
			(retention) => {
				const declaration = new TopicDeclaration({
					topic,
					owner: "billing",
					retention,
					deduplicationWindowMs: 300_000,
				});

				const recorded = TopicEntry.of(declaration, DECLARED_AT);

				expect(recorded.declarationOf(topic)).toEqual(declaration);
			},
		);
	});

	describe("differencesFrom", () => {
		it("reports a different deduplication window in the record", () => {
			const recorded = TopicEntry.of(
				ordersCreatedDeclaration({
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 60_000,
				}),
				DECLARED_AT,
			);
			const declared = TopicEntry.declaredBy(
				ordersCreatedDeclaration({
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 300_000,
				}),
			);

			const differences = recorded.differencesFrom(declared);

			expect(differences).toEqual([
				{ field: "deduplicationWindowMs", declared: 300_000, actual: 60_000 },
			]);
		});

		it.each([
			{
				difference: "a different",
				recordedLimits: { maxEntries: 10 },
				declaredLimits: { maxEntries: 20 },
				declared: 20,
				actual: 10,
			},
			{
				difference: "a missing",
				recordedLimits: {},
				declaredLimits: { maxEntries: 20 },
				declared: 20,
				actual: "none",
			},
			{
				difference: "an undeclared",
				recordedLimits: { maxEntries: 10 },
				declaredLimits: {},
				declared: "none",
				actual: 10,
			},
		])(
			"reports $difference maxEntries in the record",
			({ recordedLimits, declaredLimits, declared, actual }) => {
				const recorded = TopicEntry.of(
					limitedTopic(recordedLimits),
					DECLARED_AT,
				);
				const own = TopicEntry.declaredBy(limitedTopic(declaredLimits));

				const differences = recorded.differencesFrom(own);

				expect(differences).toEqual([
					{ field: "maxEntries", declared, actual },
				]);
			},
		);
	});

	describe("reconciledTo", () => {
		it("refuses another strategy, naming the topic", () => {
			const recorded = TopicEntry.of(
				ordersCreatedDeclaration({ maxAgeMs: 3_600_000 }),
				DECLARED_AT,
			);
			const declared = limitedTopic({});

			expect(() => recorded.reconciledTo(declared)).toThrow(
				anError(TopologyMismatchError, {
					field: "topic.retention",
					requirement:
						'untilAcknowledged on topic "orders.created", as its record entry holds, since a topic that needs another strategy is a new topic',
				}),
			);
		});
	});

	describe("decode", () => {
		it.each([
			["a topic", ordersCreatedDeclaration({ maxAgeMs: 3_600_000 })],
			["a window topic", limitedTopic({})],
			["a limited topic", limitedTopic({ maxEntries: 10, maxBytes: 1_024 })],
		])("reads back the entry of %s it encoded", (_, declaration) => {
			const entry = TopicEntry.of(declaration, DECLARED_AT);

			expect(TopicEntry.decode(entry.encode())).toEqual(entry);
		});

		it.each([
			["an age of 1 minute", { ...settings, maxAgeMs: MINUTE_MS }],
			["an age of 365 days", { ...settings, maxAgeMs: 365 * DAY_MS }],
			[
				"a deduplication window of 1 second",
				{ ...settings, deduplicationWindowMs: 1_000 },
			],
			[
				"a deduplication window of 1 day",
				{ ...settings, maxAgeMs: DAY_MS, deduplicationWindowMs: DAY_MS },
			],
		])("reads %s, at the edge of its bounds", (_, stored) => {
			expect(TopicEntry.decode(storedEntry(stored)).settings).toEqual(stored);
		});

		describe("when a stored setting breaks its rule", () => {
			it.each([
				["a strategy it does not know", { ...settings, strategy: "forever" }],
				["a maxAgeMs that is text", { ...settings, maxAgeMs: "60000" }],
				["an age just under 1 minute", { ...settings, maxAgeMs: 59_999 }],
				[
					"an age just over 365 days",
					{ ...settings, maxAgeMs: 365 * DAY_MS + 1 },
				],
				["an age that is a fraction", { ...settings, maxAgeMs: 60_000.5 }],
				[
					"no deduplication window",
					{ ...settings, deduplicationWindowMs: undefined },
				],
				[
					"a deduplication window just under 1 second",
					{ ...settings, deduplicationWindowMs: 999 },
				],
				[
					"a deduplication window just over 1 day",
					{
						...settings,
						maxAgeMs: 2 * DAY_MS,
						deduplicationWindowMs: DAY_MS + 1,
					},
				],
				[
					"a deduplication window just over the topic's age",
					{ ...settings, deduplicationWindowMs: MINUTE_MS + 1 },
				],
				[
					"a deduplication window that is a fraction",
					{ ...settings, deduplicationWindowMs: 1_000.5 },
				],
				["a maxEntries of 0", { ...settings, maxEntries: 0 }],
				["a maxBytes that is a fraction", { ...settings, maxBytes: 1.5 }],
				["a maxEntries that is text", { ...settings, maxEntries: "10" }],
				[
					"a subscription's settings",
					{
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 3,
						parkingAgeMs: 3_600_000,
					},
				],
			])("refuses settings holding %s", (_, stored) => {
				expect(() => TopicEntry.decode(storedEntry(stored))).toThrow(
					anError(InvalidRecordEntryError, { field: "settings" }),
				);
			});
		});
	});
});
