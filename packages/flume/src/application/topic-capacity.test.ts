import { beforeEach, describe, expect, it } from "bun:test";
import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { anError } from "../test-support/an-error";
import { appendCopies } from "../test-support/append-copies";
import { connectedBroker } from "../test-support/connected-broker";
import { ordersCapacity } from "../test-support/orders-capacity";
import { rejectionOf } from "../test-support/rejection-of";
import { windowSettings } from "../test-support/window-settings";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { LENGTH_READ_PERIOD_MS, TopicCapacity } from "./topic-capacity";

describe(TopicCapacity, () => {
	const topic = new Topic("orders");
	const eventId = new EventId({ producer: "billing", value: "event-1" });
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;

	beforeEach(async () => {
		server = new FakeServer({ capsTopicEntries: false });
		clock = new FakeClock();
		broker = await connectedBroker(server, { clock });
	});

	it("admits an emit to a topic below its recorded maxEntries", async () => {
		appendCopies(server, topic, 1);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });

		const admitted = capacity.admit(topic, eventId);

		expect(await admitted).toBeUndefined();
	});

	it("refuses an emit as full once the topic holds its recorded maxEntries", async () => {
		appendCopies(server, topic, 2);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });

		const refusal = await rejectionOf(capacity.admit(topic, eventId));

		expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
	});

	it("admits on the length it read until the read period has passed", async () => {
		appendCopies(server, topic, 1);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
		await capacity.admit(topic, eventId);
		appendCopies(server, topic, 1);
		clock.advance(LENGTH_READ_PERIOD_MS - 1);

		const admitted = capacity.admit(topic, eventId);

		expect(await admitted).toBeUndefined();
	});

	it("reads the length again once the read period has passed", async () => {
		appendCopies(server, topic, 1);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
		await capacity.admit(topic, eventId);
		appendCopies(server, topic, 1);
		clock.advance(LENGTH_READ_PERIOD_MS);

		const refusal = await rejectionOf(capacity.admit(topic, eventId));

		expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
	});

	it("admits an emit to a topic whose recorded retention no longer sets maxEntries", async () => {
		appendCopies(server, topic, 2);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });

		capacity.govern(windowSettings(3_600_000, [topic]));

		expect(await capacity.admit(topic, eventId)).toBeUndefined();
	});

	describe("when the broker caps a topic's entries itself", () => {
		it("admits without reading the topic's length", async () => {
			const capping = new FakeServer();
			appendCopies(capping, topic, 2);
			const capacity = ordersCapacity({
				maxEntries: 2,
				broker: await connectedBroker(capping, { clock }),
				clock,
			});

			const admitted = capacity.admit(topic, eventId);

			expect(await admitted).toBeUndefined();
		});
	});

	describe("when the broker's connection is down", () => {
		it("refuses the emit as disconnected", async () => {
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.dropConnection();

			const refusal = await rejectionOf(capacity.admit(topic, eventId));

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});
	});

	describe("when the topic's length cannot be read", () => {
		const failure = new Error("control connection reset");

		it("refuses the emit as record-unavailable, carrying the broker's error", async () => {
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.failLengthReadsWith(failure);

			const refusal = await rejectionOf(capacity.admit(topic, eventId));

			expect(refusal).toEqual(
				anError(PublishRefusedError, {
					reason: "record-unavailable",
					cause: failure,
				}),
			);
		});

		it("reads the length again at the next emit", async () => {
			appendCopies(server, topic, 2);
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.failLengthReadsWith(failure);
			await rejectionOf(capacity.admit(topic, eventId));
			broker.failLengthReadsWith(undefined);

			const refusal = await rejectionOf(capacity.admit(topic, eventId));

			expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
		});
	});
});
