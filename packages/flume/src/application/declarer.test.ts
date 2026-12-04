import { describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { RacedTopologyStore } from "../test-support/raced-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Declarer } from "./declarer";

const topic = new Topic("orders");

function charge(delivery: DeliveryMode): Subscription {
	return new Subscription({
		topic,
		namespace: "billing",
		name: "charge",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery,
	});
}

const orders = new TopicDeclaration({
	topic,
	owner: "billing",
	retention: Retention.DEFAULT,
});

describe(Declarer, () => {
	describe("when another writer creates each resource between its inspection and its create", () => {
		function racedStore(): RacedTopologyStore {
			const store = new RacedTopologyStore(new FakeServer(), new FakeClock());
			store.loseTopicCreatesTo([
				{ field: "max_msgs", declared: -1, actual: 1_000 },
			]);
			store.losePositionCreatesTo([
				{ field: "ack_wait", declared: 30_000, actual: 5_000 },
			]);
			return store;
		}

		it("reports each setting the other writer's resources hold differently as drift on a declare", async () => {
			const outcome = await new Declarer(racedStore()).declare({
				topics: [orders],
				subscriptions: [charge(DeliveryMode.Competing)],
			});

			expect(outcome.drift).toEqual([
				{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "ack_wait",
					declared: 30_000,
					actual: 5_000,
				},
			]);
		});

		it("reports the setting the other writer's position holds differently as drift on a verify", async () => {
			const store = racedStore();
			await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [],
			});
			await new Declarer(store).declare({
				topics: [],
				subscriptions: [charge(DeliveryMode.Broadcast)],
			});
			await store.deletePosition(charge(DeliveryMode.Broadcast));

			const outcome = await new Declarer(store).verify({
				topics: [],
				subscriptions: [charge(DeliveryMode.Broadcast)],
			});

			expect(outcome.drift).toEqual([
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "ack_wait",
					declared: 30_000,
					actual: 5_000,
				},
			]);
		});
	});
});
