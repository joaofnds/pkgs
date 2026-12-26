import { describe, expect, it } from "bun:test";

import { RetireRejectedError, Topic } from "../index";
import { anError } from "../test-support/an-error";
import { entryState } from "../test-support/entry-state";
import { fakeInstance } from "../test-support/fake-instance";
import { InterruptedTopologyStore } from "../test-support/interrupted-topology-store";
import { recordTopic } from "../test-support/record-topic";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { Retirer } from "./retirer";

const orders = new Topic("orders");

describe(Retirer, () => {
	describe("when another service declares the topic just after the retire found no owner", () => {
		it("rejects as not declared, and leaves the owner its topic", async () => {
			const server = new FakeServer();
			const store = new InterruptedTopologyStore(
				server.state,
				fakeInstance(new FakeClock()),
			);
			store.interruptAfterFirstEntryRead(() => {
				server.state.createTopic(orders);
				recordTopic(server, orders, 60_000);
			});

			const rejection = await rejectionOf(
				new Retirer(store).retireTopic(orders, "shipping"),
			);

			expect({
				rejection,
				state: entryState(server.state.topicEntry("orders")),
				stream: server.state.inspectTopic(orders).kind,
			}).toEqual({
				rejection: anError(RetireRejectedError, { reason: "not-declared" }),
				state: "active",
				stream: "present",
			});
		});
	});
});
