import { beforeEach, describe, expect, it } from "bun:test";
import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { EmittedEvent } from "../ports/emitted-event";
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
import { TopicCapacity } from "./topic-capacity";

describe(TopicCapacity, () => {
	const topic = new Topic("orders");
	const event: EmittedEvent = {
		topic,
		eventId: new EventId({ producer: "billing", value: "event-1" }),
	};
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

		const admitted = capacity.admit(event);

		expect(await admitted).toBeUndefined();
	});

	it("refuses an emit as full once the topic holds its recorded maxEntries", async () => {
		appendCopies(server, topic, 2);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });

		const refusal = await rejectionOf(capacity.admit(event));

		expect(refusal).toEqual(
			anError(PublishRefusedError, { reason: "full", eventId: "event-1" }),
		);
	});

	it("admits on the length it read for one second", async () => {
		appendCopies(server, topic, 1);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
		await capacity.admit(event);
		appendCopies(server, topic, 1);
		clock.advance(999);

		const admitted = capacity.admit(event);

		expect(await admitted).toBeUndefined();
	});

	it("reads the length again after one second", async () => {
		appendCopies(server, topic, 1);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
		await capacity.admit(event);
		appendCopies(server, topic, 1);
		clock.advance(1_000);

		const refusal = await rejectionOf(capacity.admit(event));

		expect(refusal).toEqual(
			anError(PublishRefusedError, { reason: "full", eventId: "event-1" }),
		);
	});

	it("admits an emit to a topic whose recorded retention no longer sets maxEntries", async () => {
		appendCopies(server, topic, 2);
		const capacity = ordersCapacity({ maxEntries: 2, broker, clock });

		capacity.govern(windowSettings(3_600_000, [topic]));

		expect(await capacity.admit(event)).toBeUndefined();
	});

	describe("when the broker caps a topic's entries itself", () => {
		it("leaves the topic's cap to the broker", async () => {
			const capping = new FakeServer();
			const capacity = ordersCapacity({
				maxEntries: 2,
				broker: await connectedBroker(capping, { clock }),
				clock,
			});

			expect(capacity.caps(topic)).toBe(false);
		});
	});

	describe("when the broker's connection is down", () => {
		it("refuses the emit as disconnected", async () => {
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.dropConnection();

			const refusal = await rejectionOf(capacity.admit(event));

			expect(refusal).toEqual(
				anError(PublishRefusedError, {
					reason: "disconnected",
					eventId: "event-1",
				}),
			);
		});
	});

	describe("when the topic's length cannot be read", () => {
		const failure = new Error("control connection reset");

		it("refuses the emit as record-unavailable, carrying the broker's error", async () => {
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.failLengthReadsWith(failure);

			const refusal = await rejectionOf(capacity.admit(event));

			expect(refusal).toEqual(
				anError(PublishRefusedError, {
					reason: "record-unavailable",
					eventId: "event-1",
					cause: failure,
				}),
			);
		});

		it("reads the length again at the next emit", async () => {
			appendCopies(server, topic, 2);
			const capacity = ordersCapacity({ maxEntries: 2, broker, clock });
			broker.failLengthReadsWith(failure);
			await rejectionOf(capacity.admit(event));
			broker.restoreLengthReads();

			const refusal = await rejectionOf(capacity.admit(event));

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "full", eventId: "event-1" }),
			);
		});
	});
});
