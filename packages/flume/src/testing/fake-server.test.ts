import { beforeEach, describe, expect, it } from "bun:test";

import { EventId, Retention, Topic } from "../index";
import { acks } from "../test-support/acks";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { envelopeBytes } from "../test-support/envelope-bytes";
import { jsonBytes } from "../test-support/json-bytes";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { RecordingMember } from "../test-support/recording-member";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";

const orders = new Topic("orders");
const charge = ordersSubscription("charge");
const record = {
	kind: "subscription",
	subscription: charge,
} as const;
const frame = Uint8Array.of(6);

describe(FakeServer, () => {
	it("refuses to replace an entry another instance changed", () => {
		const server = new FakeServer();
		server.state.createEntry(record, Uint8Array.of(1));

		const replaced = server.state.replaceEntry(record, {
			current: Uint8Array.of(2),
			next: Uint8Array.of(3),
		});

		expect({ replaced, entry: server.state.readEntry(record) }).toEqual({
			replaced: false,
			entry: { kind: "present", bytes: Uint8Array.of(1) },
		});
	});

	describe("published", () => {
		const placed = new EventId({ producer: "billing", value: "order-1" });

		it("gives the id and the payload of each event", async () => {
			const server = new FakeServer();
			const broker = await connectedBroker(server, { clock: new FakeClock() });
			server.state.createTopic(orders);
			const body = envelopeBytes(placed, jsonBytes({ cents: 4200 }));

			await broker.publish(orders, body, placed);

			expect(
				server.published.map(({ id, payload }) => ({ id, payload })),
			).toEqual([{ id: "order-1", payload: { cents: 4200 } }]);
		});

		it("decodes a payload with the codec it is given", async () => {
			const server = new FakeServer({ codec: new RawBytesCodec() });
			const broker = await connectedBroker(server, { clock: new FakeClock() });
			server.state.createTopic(orders);
			const body = envelopeBytes(placed, Uint8Array.of(7));

			await broker.publish(orders, body, placed);

			expect(server.published.map(({ payload }) => payload)).toEqual([
				Uint8Array.of(7),
			]);
		});
	});

	describe("reset", () => {
		let server: FakeServer;

		beforeEach(async () => {
			server = new FakeServer();
			const broker = await connectedBroker(server, { clock: new FakeClock() });
			server.state.createTopic(orders, Retention.window({ maxAgeMs: 60_000 }));
			await RecordingMember.join(broker, charge);
			await publishOrders(broker, 1);
			server.state.createEntry(record, Uint8Array.of(1));
			server.state.recordParked(charge, Uint8Array.of(5));
			server.state.lost(charge, "messages");
		});

		it("forgets every message published to it", () => {
			server.reset();

			expect(server.published).toEqual([]);
		});

		it("holds no topic", () => {
			server.reset();

			expect(server.state.hasTopic(orders)).toBe(false);
		});

		it("holds no message for a topic", () => {
			server.reset();

			expect(server.state.topicLength(orders)).toBe(0);
		});

		it("forgets every dead letter", () => {
			server.reset();

			expect(server.state.parkedBy(charge)).toEqual([]);
		});

		it("forgets what was declared", () => {
			server.reset();

			expect({
				topic: server.state.inspectTopic(orders).kind,
				position: server.state.inspectPosition(charge).kind,
				entry: server.state.readEntry(record).kind,
				subscriptions: server.state.listSubscriptions(orders),
			}).toEqual({
				topic: "absent",
				position: "absent",
				entry: "absent",
				subscriptions: [],
			});
		});

		it("forgets the events it counted as missed", () => {
			server.reset();

			expect(server.state.gaps(orders)).toEqual([]);
		});

		it("creates positions a test made it refuse", () => {
			server.state.failPositionCreatesWith(new Error("refused"));

			server.reset();
			server.state.createTopic(orders);

			expect(() => server.state.createPosition(charge, "new")).not.toThrow();
		});

		it("deletes what a test made it refuse to delete", () => {
			server.state.failPositionDeletesWith(new Error("refused"));
			server.state.failTopicDeletesWith(new Error("refused"));

			server.reset();

			expect(() => {
				server.state.deletePositionByFlume(charge);
				server.state.deleteTopicByFlume(orders);
			}).not.toThrow();
		});

		it("replaces an entry after a test made it lose a replacement", () => {
			server.state.loseNextEntryReplacement();

			server.reset();
			const current = server.state.createEntry(record, Uint8Array.of(1));

			expect(
				server.state.replaceEntry(record, { current, next: Uint8Array.of(2) }),
			).toBe(true);
		});

		it("parks a dead letter a test made it refuse", () => {
			server.state.refuseParkingWith(charge, new Error("refused"));

			server.reset();
			server.state.park(charge, frame, { delivery: "topic:2", parkedAtMs: 0 });

			expect(server.state.parkedBy(charge)).toEqual([frame]);
		});

		it("parks into a parking a test deleted", () => {
			server.state.deleteParking(charge);

			server.reset();
			server.state.park(charge, frame, { delivery: "topic:2", parkedAtMs: 0 });

			expect(server.state.parkedBy(charge)).toEqual([frame]);
		});

		it("parks a delivery again it parked before", () => {
			server.state.park(charge, frame, { delivery: "topic:2", parkedAtMs: 0 });

			server.reset();
			server.state.park(charge, frame, { delivery: "topic:2", parkedAtMs: 0 });

			expect(server.state.parkedBy(charge)).toEqual([frame]);
		});

		it("ends no consumer of an instance connected before", async () => {
			const broker = server.broker("0000000000000001");
			const consumer = await consumeDeclared(broker, charge, acks);

			server.reset();
			server.state.deleteTopic(orders);

			expect(consumer.lifetime.state).toEqual({ status: "running" });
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

			expect(server.state.adoptClock(new FakeClock())).toBe(clock);
		});
	});
});
