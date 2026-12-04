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

const DECLARED_AT = 1_780_000_000_000;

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
