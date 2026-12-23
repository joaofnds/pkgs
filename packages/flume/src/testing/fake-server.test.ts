import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "../index";
import { connectedBroker } from "../test-support/connected-broker";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";

const orders = new Topic("orders");
const charge = ordersSubscription("charge");
const record = {
	kind: "subscription",
	subscription: charge,
} as const;

describe(FakeServer, () => {
	describe("reset", () => {
		let server: FakeServer;

		beforeEach(async () => {
			server = new FakeServer();
			const broker = await connectedBroker(server, { clock: new FakeClock() });
			server.createTopic(orders);
			await RecordingMember.join(broker, charge);
			await publishOrders(broker, 1);
			server.createEntry(record, Uint8Array.of(1));
			server.recordParked(charge, Uint8Array.of(5));
			server.lost(charge, "messages");
		});

		it("forgets every message published to it", () => {
			server.reset();

			expect(server.published).toEqual([]);
		});

		it("holds no message for a topic", () => {
			server.reset();

			expect(server.topicLength(orders)).toBe(0);
		});

		it("forgets every dead letter", () => {
			server.reset();

			expect(server.parkedBy(charge)).toEqual([]);
		});

		it("forgets what was declared", () => {
			server.reset();

			expect({
				topic: server.inspectTopic(orders).kind,
				position: server.inspectPosition(charge).kind,
				entry: server.readEntry(record).kind,
				subscriptions: server.listSubscriptions(orders),
			}).toEqual({
				topic: "absent",
				position: "absent",
				entry: "absent",
				subscriptions: [],
			});
		});

		it("forgets the events it counted as missed", () => {
			server.reset();

			expect(server.gaps(orders)).toEqual([]);
		});

		it("creates positions a test made it refuse", () => {
			server.failPositionCreatesWith(new Error("refused"));

			server.reset();

			expect(() => server.createPosition(charge, "new")).not.toThrow();
		});

		it("deletes what a test made it refuse to delete", () => {
			server.failPositionDeletesWith(new Error("refused"));
			server.failTopicDeletesWith(new Error("refused"));

			server.reset();

			expect(() => {
				server.deletePositionByFlume(charge);
				server.deleteTopicByFlume(orders);
			}).not.toThrow();
		});

		it("replaces an entry after a test made it lose a replacement", () => {
			server.loseNextEntryReplacement();

			server.reset();
			const current = server.createEntry(record, Uint8Array.of(1));

			expect(
				server.replaceEntry(record, { current, next: Uint8Array.of(2) }),
			).toBe(true);
		});

		it("forgets that a test deleted a topic", async () => {
			server.deleteTopic(orders);

			server.reset();

			expect(server.isLost(orders)).toBe(false);
		});

		it("parks a dead letter a test made it refuse", () => {
			server.refuseParkingWith(charge, new Error("refused"));

			server.reset();

			expect(() => server.recordParked(charge, Uint8Array.of(6))).not.toThrow();
		});

		it("connects an instance under an id used before", async () => {
			server.reset();
			const broker = await connectedBroker(server, { clock: new FakeClock() });

			expect(server.broker(broker.instance.id)).toBe(broker);
		});

		it("takes the clock of the first instance to connect afterwards", async () => {
			const clock = new FakeClock();
			clock.advance(5_000);

			server.reset();
			await connectedBroker(server, { clock });

			expect(server.adoptClock(new FakeClock())).toBe(clock);
		});
	});
});
