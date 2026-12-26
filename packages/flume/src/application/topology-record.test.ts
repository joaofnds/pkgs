import { describe, expect, it } from "bun:test";

import { Topic } from "../domain/topic";
import { fakeInstance } from "../test-support/fake-instance";
import { jsonBytes } from "../test-support/json-bytes";
import { ordersSubscription } from "../test-support/orders-subscription";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { FakeClock } from "../testing/fake-clock";
import { FakeServerState } from "../testing/fake-server-state";
import { FakeTopologyStore } from "../testing/fake-topology-store";
import { TopologyRecord } from "./topology-record";

const topic = new Topic("orders");
const charge = ordersSubscription("charge", { maxAttempts: 3 });

describe(TopologyRecord, () => {
	describe("when a subscription's position is gone", () => {
		const topicEntry = { kind: "topic", topic } as const;
		const subscriptionEntry = {
			kind: "subscription",
			subscription: charge,
		} as const;
		const unreadable = utf8Bytes("{");
		const newer = jsonBytes({ version: 2 });

		it.each([
			{
				entry: "subscription",
				state: "undecodable",
				address: subscriptionEntry,
				bytes: unreadable,
				reason: "invalid-record",
			},
			{
				entry: "subscription",
				state: "of a newer version",
				address: subscriptionEntry,
				bytes: newer,
				reason: "unsupported-record-version",
			},
			{
				entry: "topic",
				state: "undecodable",
				address: topicEntry,
				bytes: unreadable,
				reason: "invalid-record",
			},
			{
				entry: "topic",
				state: "of a newer version",
				address: topicEntry,
				bytes: newer,
				reason: "unsupported-record-version",
			},
		] as const)(
			"ends it with the cause of a $entry entry that is $state",
			async ({ address, bytes, reason }) => {
				const server = new FakeServerState();
				server.createEntry(address, bytes);
				const store = new FakeTopologyStore(
					server,
					fakeInstance(new FakeClock()),
				);

				const ending = await new TopologyRecord(store).endingOf(charge);

				expect(ending).toBe(reason);
			},
		);
	});
});
