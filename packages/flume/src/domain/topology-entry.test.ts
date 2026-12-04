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
import { RecordingHandler } from "../testing/recording-handler";
import { InvalidRecordEntryError } from "./invalid-record-entry-error";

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
				settings: { strategy: "untilAcknowledged", maxAgeMs: 3_600_000 },
			});
		});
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
				settings: { delivery: "competing", leaseMs: 30_000, maxAttempts: 3 },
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
				settings: { strategy: "untilAcknowledged", maxAgeMs: 3_600_000 },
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
			const topicSettings = { strategy: "untilAcknowledged", maxAgeMs: 60_000 };
			const subscriptionSettings = {
				delivery: "competing",
				leaseMs: 30_000,
				maxAttempts: 3,
			};

			function entry(settings: unknown): Uint8Array {
				return json({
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
					json({ declaredAt: 1, settings: topicSettings }),
				],
				[
					"declaredAt",
					"a declaredAt that is text",
					"topic",
					json({ owner: "billing", declaredAt: "1", settings: topicSettings }),
				],
				[
					"state",
					"no state",
					"topic",
					json({ owner: "billing", declaredAt: 1, settings: topicSettings }),
				],
				[
					"state",
					"a state it does not know",
					"topic",
					json({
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
