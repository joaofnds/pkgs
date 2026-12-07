import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	Retention,
	RetryPolicy,
	Subscription,
	Topic,
	TopicDeclaration,
	TopologyEntry,
} from "../index";
import { anError } from "../test-support/an-error";
import { RecordingHandler } from "../testing/recording-handler";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";
import { DEFAULT_PARKING_AGE_MS } from "./subscription";
import { UnsupportedRecordVersionError } from "./unsupported-record-version-error";

const DECLARED_AT = 1_780_000_000_000;

function text(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

function json(value: unknown): Uint8Array {
	return text(JSON.stringify(value));
}

function refusal(decode: () => unknown): unknown {
	try {
		decode();
	} catch (error) {
		return error;
	}
	throw new Error("decoded without a refusal");
}

function decoded(entry: TopologyEntry): unknown {
	return JSON.parse(new TextDecoder().decode(entry.encode()));
}

function limitedTopic(limits: {
	maxEntries?: number;
	maxBytes?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.window({ maxAgeMs: 3_600_000, ...limits }),
	});
}

describe(TopologyEntry, () => {
	describe("forTopic", () => {
		it("records the owner, the first-declared server time and the retention", () => {
			const declaration = new TopicDeclaration({
				topic: new Topic("orders.created"),
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			});

			const entry = TopologyEntry.forTopic(declaration, DECLARED_AT);

			expect(decoded(entry)).toEqual({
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
	});

	describe("forTopic with limits", () => {
		it("records the declared maxEntries and maxBytes with the retention", () => {
			const declaration = limitedTopic({ maxEntries: 10, maxBytes: 1_024 });

			const entry = TopologyEntry.forTopic(declaration, DECLARED_AT);

			expect(decoded(entry)).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: DECLARED_AT,
				state: "active",
				settings: {
					strategy: "window",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
					maxEntries: 10,
					maxBytes: 1_024,
				},
			});
		});
	});

	describe("forTopic with a deduplication window", () => {
		it("records the declared window with the retention", () => {
			const declaration = new TopicDeclaration({
				topic: new Topic("orders.created"),
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
				deduplicationWindowMs: 300_000,
			});

			const entry = TopologyEntry.forTopic(declaration, DECLARED_AT);

			expect(entry.settings).toEqual({
				strategy: "untilAcknowledged",
				maxAgeMs: 3_600_000,
				deduplicationWindowMs: 300_000,
			});
		});
	});

	describe("differencesFrom", () => {
		it("reports a different deduplication window in the record", () => {
			const windowed = (deduplicationWindowMs: number) =>
				TopologyEntry.forTopic(
					new TopicDeclaration({
						topic: new Topic("orders.created"),
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
						deduplicationWindowMs,
					}),
					DECLARED_AT,
				);

			const differences = windowed(60_000).differencesFrom(windowed(300_000));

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
		] as const)(
			"reports $difference maxEntries in the record",
			({ recordedLimits, declaredLimits, declared, actual }) => {
				const recorded = TopologyEntry.forTopic(
					limitedTopic(recordedLimits),
					DECLARED_AT,
				);
				const own = TopologyEntry.forTopic(
					limitedTopic(declaredLimits),
					DECLARED_AT,
				);

				expect(recorded.differencesFrom(own)).toEqual([
					{ field: "maxEntries", declared, actual },
				]);
			},
		);
	});

	describe("forSubscription", () => {
		it("records the namespace as owner and the flume-enforced settings", () => {
			const subscription = new Subscription({
				topic: new Topic("orders.created"),
				namespace: "shipping",
				name: "label",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
			});

			const entry = TopologyEntry.forSubscription(subscription, DECLARED_AT);

			expect(decoded(entry)).toEqual({
				version: 1,
				owner: "shipping",
				declaredAt: DECLARED_AT,
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 3,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
		});
	});

	describe("retire", () => {
		it("records the entry as retired with its owner, first-declared time and settings", () => {
			const entry = TopologyEntry.forTopic(
				new TopicDeclaration({
					topic: new Topic("orders.created"),
					owner: "billing",
					retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
				}),
				DECLARED_AT,
			);

			const retired = entry.retire();

			expect(decoded(retired)).toEqual({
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
			const declaration = new TopicDeclaration({
				topic: new Topic("orders.created"),
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
			});
			const retired = TopologyEntry.forTopic(declaration, DECLARED_AT).retire();

			const reconciled = retired.reconciledTo(
				TopologyEntry.forTopic(declaration, DECLARED_AT + 1),
			);

			expect(reconciled.state).toBe("retired");
		});
	});

	describe("decode", () => {
		it.each([
			[
				"topic",
				"topic",
				TopologyEntry.forTopic(
					new TopicDeclaration({
						topic: new Topic("orders.created"),
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: 3_600_000 }),
					}),
					DECLARED_AT,
				),
			],
			[
				"window topic",
				"topic",
				TopologyEntry.forTopic(
					new TopicDeclaration({
						topic: new Topic("orders.created"),
						owner: "billing",
						retention: Retention.window({ maxAgeMs: 3_600_000 }),
					}),
					DECLARED_AT,
				),
			],
			[
				"limited topic",
				"topic",
				TopologyEntry.forTopic(
					limitedTopic({ maxEntries: 10, maxBytes: 1_024 }),
					DECLARED_AT,
				),
			],
			[
				"subscription",
				"subscription",
				TopologyEntry.forSubscription(
					new Subscription({
						topic: new Topic("orders.created"),
						namespace: "shipping",
						name: "label",
						handler: new RecordingHandler(),
						retry: new RetryPolicy({ maxAttempts: 3 }),
						delivery: DeliveryMode.Competing,
					}),
					DECLARED_AT,
				),
			],
			[
				"broadcast subscription",
				"subscription",
				TopologyEntry.forSubscription(
					new Subscription({
						topic: new Topic("orders.created"),
						namespace: "shipping",
						name: "audit",
						handler: new RecordingHandler(),
						retry: new RetryPolicy({ maxAttempts: 3 }),
						delivery: DeliveryMode.Broadcast,
					}),
					DECLARED_AT,
				),
			],
			[
				"retired subscription",
				"subscription",
				TopologyEntry.forSubscription(
					new Subscription({
						topic: new Topic("orders.created"),
						namespace: "shipping",
						name: "label",
						handler: new RecordingHandler(),
						retry: new RetryPolicy({ maxAttempts: 3 }),
						delivery: DeliveryMode.Competing,
					}),
					DECLARED_AT,
				).retire(),
			],
		] as const)("reads back a %s entry it encoded", (_, kind, entry) => {
			expect(TopologyEntry.decode(entry.encode(), kind)).toEqual(entry);
		});

		describe("when the bytes are not a record entry", () => {
			const topicSettings = {
				strategy: "untilAcknowledged",
				maxAgeMs: 60_000,
				deduplicationWindowMs: 60_000,
			};
			const subscriptionSettings = {
				delivery: "competing",
				leaseMs: 30_000,
				maxAttempts: 3,
				parkingAgeMs: 3_600_000,
			};

			function entry(settings: unknown): Uint8Array {
				return json({
					version: 1,
					owner: "billing",
					declaredAt: 1,
					state: "active",
					settings,
				});
			}

			it.each([
				[
					"encoding",
					"an owner that is not UTF-8",
					"topic",
					new Uint8Array([...text('{"owner":"'), 0xff, ...text('"}')]),
				],
				["encoding", "text that is not JSON", "topic", text("{")],
				["entry", "a JSON array", "topic", json([])],
				[
					"owner",
					"no owner",
					"topic",
					json({ version: 1, declaredAt: 1, settings: topicSettings }),
				],
				[
					"declaredAt",
					"a declaredAt that is text",
					"topic",
					json({
						version: 1,
						owner: "billing",
						declaredAt: "1",
						settings: topicSettings,
					}),
				],
				[
					"state",
					"no state",
					"topic",
					json({
						version: 1,
						owner: "billing",
						declaredAt: 1,
						settings: topicSettings,
					}),
				],
				[
					"state",
					"a state it does not know",
					"topic",
					json({
						version: 1,
						owner: "billing",
						declaredAt: 1,
						state: "deleted",
						settings: topicSettings,
					}),
				],
				["settings", "no settings", "topic", entry(undefined)],
				[
					"settings",
					"a strategy it does not know",
					"topic",
					entry({ ...topicSettings, strategy: "forever" }),
				],
				[
					"settings",
					"a maxAgeMs that is text",
					"topic",
					entry({ ...topicSettings, maxAgeMs: "60000" }),
				],
				[
					"settings",
					"subscription settings at a topic address",
					"topic",
					entry(subscriptionSettings),
				],
				[
					"settings",
					"topic settings at a subscription address",
					"subscription",
					entry(topicSettings),
				],
				[
					"settings",
					"a delivery it does not know",
					"subscription",
					entry({ ...subscriptionSettings, delivery: "fanout" }),
				],
				[
					"settings",
					"a leaseMs that is text",
					"subscription",
					entry({ ...subscriptionSettings, leaseMs: "1" }),
				],
				[
					"settings",
					"a maxAttempts that is text",
					"subscription",
					entry({ ...subscriptionSettings, maxAttempts: "1" }),
				],
				[
					"settings",
					"no parkingAgeMs",
					"subscription",
					entry({ ...subscriptionSettings, parkingAgeMs: undefined }),
				],
			] as const)(
				"refuses it as an invalid %s given %s",
				(field, _, kind, bytes) => {
					const error = refusal(() => TopologyEntry.decode(bytes, kind));

					expect(error).toBeInstanceOf(InvalidRecordEntryError);
					expect(error).toHaveProperty("field", field);
				},
			);
		});
	});

	describe("decode of an entry another writer stored", () => {
		const DAY = 24 * 60 * 60 * 1000;
		const topicSettings = {
			strategy: "untilAcknowledged",
			maxAgeMs: 60_000,
			deduplicationWindowMs: 60_000,
		} as const;
		const subscriptionSettings = {
			delivery: DeliveryMode.Competing,
			leaseMs: 30_000,
			maxAttempts: 3,
			parkingAgeMs: 3_600_000,
		} as const;

		function stored(fields: {
			readonly settings: object;
			readonly [field: string]: unknown;
		}): Uint8Array {
			return json({
				version: 1,
				owner: "billing",
				declaredAt: 1,
				state: "active",
				...fields,
			});
		}

		it.each([
			["an age of 1 minute", "topic", { ...topicSettings, maxAgeMs: 60_000 }],
			[
				"an age of 365 days",
				"topic",
				{ ...topicSettings, maxAgeMs: 365 * DAY },
			],
			[
				"a deduplication window of 1 second",
				"topic",
				{ ...topicSettings, deduplicationWindowMs: 1_000 },
			],
			[
				"a deduplication window of 1 day",
				"topic",
				{ ...topicSettings, maxAgeMs: DAY, deduplicationWindowMs: DAY },
			],
			[
				"1 attempt",
				"subscription",
				{ ...subscriptionSettings, maxAttempts: 1 },
			],
			[
				"20 attempts",
				"subscription",
				{ ...subscriptionSettings, maxAttempts: 20 },
			],
			[
				"a lease of 5 seconds",
				"subscription",
				{ ...subscriptionSettings, leaseMs: 5_000 },
			],
			[
				"a lease of 5 minutes",
				"subscription",
				{ ...subscriptionSettings, leaseMs: 300_000 },
			],
			[
				"a parking age of 1 hour",
				"subscription",
				{ ...subscriptionSettings, parkingAgeMs: 3_600_000 },
			],
			[
				"a parking age of 365 days",
				"subscription",
				{ ...subscriptionSettings, parkingAgeMs: 365 * DAY },
			],
		] as const)(
			"reads an entry holding %s, at the edge of doc-79's bounds",
			(_, kind, settings) => {
				expect(
					TopologyEntry.decode(stored({ settings }), kind).settings,
				).toEqual(settings);
			},
		);

		it("ignores a field it does not know", () => {
			const entry = { owner: "billing", declaredAt: 1, state: "active" };

			const read = TopologyEntry.decode(
				json({
					version: 1,
					...entry,
					note: "added by a later release",
					settings: { ...topicSettings, hint: 1 },
				}),
				"topic",
			);

			const known = ({
				owner,
				declaredAt,
				state,
				settings,
			}: TopologyEntry) => ({
				owner,
				declaredAt,
				state,
				settings,
			});
			expect(known(read)).toEqual(
				known(
					TopologyEntry.decode(stored({ settings: topicSettings }), "topic"),
				),
			);
		});

		describe("when it holds fields a later release added", () => {
			const later = json({
				version: 1,
				owner: "billing",
				declaredAt: 1,
				state: "active",
				note: "added by a later release",
				settings: { ...topicSettings, hint: 1 },
			});
			const declared = TopologyEntry.forTopic(
				new TopicDeclaration({
					topic: new Topic("orders.created"),
					owner: "billing",
					retention: Retention.untilAcknowledged({ maxAgeMs: 120_000 }),
				}),
				DECLARED_AT,
			);

			it("keeps them when it retires the entry", () => {
				const retired = TopologyEntry.decode(later, "topic").retire();

				expect(decoded(retired)).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: 1,
					state: "retired",
					note: "added by a later release",
					settings: { ...topicSettings, hint: 1 },
				});
			});

			it("keeps them when it reconciles the entry to a declaration", () => {
				const reconciled = TopologyEntry.decode(later, "topic").reconciledTo(
					declared,
				);

				expect(decoded(reconciled)).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: 1,
					state: "active",
					note: "added by a later release",
					settings: {
						...topicSettings,
						maxAgeMs: 120_000,
						deduplicationWindowMs: 120_000,
						hint: 1,
					},
				});
			});
		});

		it.each([
			[
				"settings",
				"an age just under 1 minute",
				"topic",
				stored({ settings: { ...topicSettings, maxAgeMs: 59_999 } }),
			],
			[
				"settings",
				"an age just over 365 days",
				"topic",
				stored({ settings: { ...topicSettings, maxAgeMs: 365 * DAY + 1 } }),
			],
			[
				"settings",
				"an age that is a fraction",
				"topic",
				stored({ settings: { ...topicSettings, maxAgeMs: 60_000.5 } }),
			],
			[
				"settings",
				"no deduplication window",
				"topic",
				stored({
					settings: { ...topicSettings, deduplicationWindowMs: undefined },
				}),
			],
			[
				"settings",
				"a deduplication window just under 1 second",
				"topic",
				stored({ settings: { ...topicSettings, deduplicationWindowMs: 999 } }),
			],
			[
				"settings",
				"a deduplication window just over 1 day",
				"topic",
				stored({
					settings: {
						...topicSettings,
						maxAgeMs: 2 * DAY,
						deduplicationWindowMs: DAY + 1,
					},
				}),
			],
			[
				"settings",
				"a deduplication window just over the topic's age",
				"topic",
				stored({
					settings: { ...topicSettings, deduplicationWindowMs: 60_001 },
				}),
			],
			[
				"settings",
				"a deduplication window that is a fraction",
				"topic",
				stored({
					settings: { ...topicSettings, deduplicationWindowMs: 1_000.5 },
				}),
			],
			[
				"settings",
				"a maxEntries of 0",
				"topic",
				stored({ settings: { ...topicSettings, maxEntries: 0 } }),
			],
			[
				"settings",
				"a maxBytes that is a fraction",
				"topic",
				stored({ settings: { ...topicSettings, maxBytes: 1.5 } }),
			],
			[
				"settings",
				"a maxEntries that is text",
				"topic",
				stored({ settings: { ...topicSettings, maxEntries: "10" } }),
			],
			[
				"settings",
				"0 attempts",
				"subscription",
				stored({ settings: { ...subscriptionSettings, maxAttempts: 0 } }),
			],
			[
				"settings",
				"21 attempts",
				"subscription",
				stored({ settings: { ...subscriptionSettings, maxAttempts: 21 } }),
			],
			[
				"settings",
				"a lease just under 5 seconds",
				"subscription",
				stored({ settings: { ...subscriptionSettings, leaseMs: 4_999 } }),
			],
			[
				"settings",
				"a lease just over 5 minutes",
				"subscription",
				stored({ settings: { ...subscriptionSettings, leaseMs: 300_001 } }),
			],
			[
				"settings",
				"a parking age just under 1 hour",
				"subscription",
				stored({
					settings: { ...subscriptionSettings, parkingAgeMs: 3_599_999 },
				}),
			],
			[
				"settings",
				"a parking age just over 365 days",
				"subscription",
				stored({
					settings: { ...subscriptionSettings, parkingAgeMs: 365 * DAY + 1 },
				}),
			],
			[
				"owner",
				"an owner that is not a namespace name",
				"topic",
				stored({ settings: topicSettings, owner: "Billing" }),
			],
			[
				"declaredAt",
				"a negative declaredAt",
				"topic",
				stored({ settings: topicSettings, declaredAt: -1 }),
			],
			[
				"declaredAt",
				"a declaredAt that is a fraction",
				"topic",
				stored({ settings: topicSettings, declaredAt: 1.5 }),
			],
			[
				"version",
				"no version",
				"topic",
				stored({ settings: topicSettings, version: undefined }),
			],
			[
				"version",
				"a version that is text",
				"topic",
				stored({ settings: topicSettings, version: "1" }),
			],
			[
				"version",
				"version 0",
				"topic",
				stored({ settings: topicSettings, version: 0 }),
			],
		] as const)(
			"refuses it as an invalid %s given %s",
			(field, _, kind, bytes) => {
				expect(refusal(() => TopologyEntry.decode(bytes, kind))).toEqual(
					anError(InvalidRecordEntryError, { field }),
				);
			},
		);

		it("refuses an entry of a version it does not support, whatever it holds", () => {
			const bytes = json({ version: 2, layout: "unknown to version 1" });

			expect(refusal(() => TopologyEntry.decode(bytes, "topic"))).toEqual(
				anError(UnsupportedRecordVersionError, { version: 2 }),
			);
		});
	});

	it.each([
		["negative", -1],
		["a fraction", DECLARED_AT + 0.5],
		["not a number", Number.NaN],
	])("refuses a first-declared server time that is %s", (_, declaredAt) => {
		const declaration = new TopicDeclaration({
			topic: new Topic("orders.created"),
			owner: "billing",
			retention: Retention.DEFAULT,
		});

		expect(() => TopologyEntry.forTopic(declaration, declaredAt)).toThrow(
			RangeError,
		);
	});
});
