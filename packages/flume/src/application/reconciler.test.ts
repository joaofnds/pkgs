import { beforeEach, describe, expect, it } from "bun:test";

import { Topic } from "../domain/topic";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { agedTopic } from "../test-support/aged-topic";
import { fakeInstance } from "../test-support/fake-instance";
import { InterruptedTopologyStore } from "../test-support/interrupted-topology-store";
import { recordTopic } from "../test-support/record-topic";
import { rejectionOf } from "../test-support/rejection-of";
import { retireTopic } from "../test-support/retire-topic";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { Declarer } from "./declarer";
import { Reconciler } from "./reconciler";

describe(Reconciler, () => {
	const RECORDED_AGE_MS = 60_000;
	const orders = new Topic("orders");
	const changed = {
		topics: [agedTopic(orders, 2 * RECORDED_AGE_MS)],
		subscriptions: [],
	};
	let server: FakeServer;
	let store: InterruptedTopologyStore;

	beforeEach(() => {
		server = new FakeServer();
		server.state.createTopic(orders);
		recordTopic(server, orders, RECORDED_AGE_MS);
		store = new InterruptedTopologyStore(
			server.state,
			fakeInstance(new FakeClock()),
		);
	});

	describe("when the broker refuses to change a topic's stream", () => {
		it("rejects with the refusal, leaving the topic's entry as it was", async () => {
			const refusal = new TopologyWriteRefusedError("permission");
			store.interruptTopicChange(() => {
				throw refusal;
			});

			const rejection = await rejectionOf(
				new Reconciler(store, new Declarer(store)).reconcile(changed),
			);

			expect({ rejection, entry: server.state.topicEntry("orders") }).toEqual({
				rejection: refusal,
				entry: expect.objectContaining({
					settings: expect.objectContaining({ maxAgeMs: RECORDED_AGE_MS }),
				}),
			});
		});
	});

	describe("when another writer retires a topic while its stream is changed", () => {
		it("reports the topic as retired, leaving its entry so", async () => {
			store.interruptTopicChange(() => retireTopic(server, "orders"));

			const reconciled = await new Reconciler(
				store,
				new Declarer(store),
			).reconcile(changed);

			expect({
				endedTopics: reconciled.endedTopics,
				entry: server.state.topicEntry("orders"),
			}).toEqual({
				endedTopics: [{ topic: orders, reason: "retired" }],
				entry: expect.objectContaining({ state: "retired" }),
			});
		});
	});
});
