import { beforeEach, describe, expect, it } from "bun:test";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry } from "../domain/topic-entry";
import { agedSettings } from "../test-support/aged-settings";
import { agedTopic } from "../test-support/aged-topic";
import { fakeInstance } from "../test-support/fake-instance";
import { ordersSubscription } from "../test-support/orders-subscription";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { FakeClock } from "../testing/fake-clock";
import { FakeServerState } from "../testing/fake-server-state";
import { FakeTopologyStore } from "../testing/fake-topology-store";
import { Declarer } from "./declarer";
import { TopologyObserver } from "./topology-observer";

const ORDERS_AGE_MS = 120_000;
const REFUNDS_AGE_MS = 90_000;

const orders = new Topic("orders");
const refunds = new Topic("refunds");
const charge = ordersSubscription("charge", { maxAttempts: 3 });

describe(TopologyObserver, () => {
	let server: FakeServerState;
	let store: FakeTopologyStore;
	let observer: TopologyObserver;

	beforeEach(() => {
		server = new FakeServerState();
		store = new FakeTopologyStore(server, fakeInstance(new FakeClock()));
		observer = new TopologyObserver(store);
	});

	it("reads the retentions recorded for its topics and for its subscriptions' topics", async () => {
		await new Declarer(store).declare({
			topics: [
				agedTopic(orders, ORDERS_AGE_MS),
				agedTopic(refunds, REFUNDS_AGE_MS),
			],
			subscriptions: [charge],
		});

		const observed = await observer.observe(
			{
				topics: [agedTopic(refunds, REFUNDS_AGE_MS)],
				subscriptions: [charge],
			},
			[],
		);

		expect(observed.retentions).toEqual(
			new Map([
				[refunds.name, agedSettings(REFUNDS_AGE_MS)],
				[orders.name, agedSettings(ORDERS_AGE_MS)],
			]),
		);
	});

	it("reports a subscription's topic whose entry it cannot read as unread", async () => {
		server.createEntry({ kind: "topic", topic: orders }, utf8Bytes("{"));

		const observed = await observer.observe(
			{ topics: [], subscriptions: [charge] },
			[],
		);

		expect(observed.unread.map(({ address }) => address)).toEqual([
			{ kind: "topic", topic: orders },
		]);
	});

	describe("when one is unreadable", () => {
		it("reports the drift of the other entries", async () => {
			server.createEntry({ kind: "topic", topic: orders }, utf8Bytes("{"));
			server.createEntry(
				{ kind: "topic", topic: refunds },
				TopicEntry.of(
					new TopicDeclaration({
						topic: refunds,
						owner: "billing",
						retention: Retention.window({ maxAgeMs: 60_000 }),
					}),
					0,
				).encode(),
			);

			const observed = await observer.observe(
				{
					topics: [
						agedTopic(orders, ORDERS_AGE_MS),
						agedTopic(refunds, REFUNDS_AGE_MS),
					],
					subscriptions: [],
				},
				[],
			);

			expect(observed.drift.map(({ topic, field }) => [topic, field])).toEqual([
				["refunds", "strategy"],
				["refunds", "maxAgeMs"],
				["refunds", "deduplicationWindowMs"],
			]);
		});
	});
});
