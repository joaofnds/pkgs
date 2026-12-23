import { beforeEach, describe, expect, it } from "bun:test";
import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { LENGTH_READ_PERIOD_MS, TopicCapacity } from "./topic-capacity";

describe("TopicCapacity", () => {
	const topic = new Topic("orders");
	const eventId = new EventId({ producer: "billing", value: "event-1" });
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;

	beforeEach(async () => {
		server = new FakeServer({ capsTopicEntries: false });
		clock = new FakeClock();
		broker = await connected(server);
	});

	async function connected(to: FakeServer): Promise<FakeBroker> {
		const connection = to.connect({
			id: "0000000000000001",
			clock,
			random: new FakeRandom(),
		});

		await connection.connect(new AbortController().signal);

		return connection;
	}

	function capacityOf(on: FakeBroker, maxEntries?: number): TopicCapacity {
		const capacity = new TopicCapacity(on.topology, clock);

		capacity.govern(new Map([[topic.key(), recorded(maxEntries)]]));

		return capacity;
	}

	function recorded(maxEntries?: number): TopicSettings {
		const retention = {
			strategy: "window",
			maxAgeMs: 3_600_000,
			deduplicationWindowMs: 120_000,
		} as const;
		return maxEntries === undefined ? retention : { ...retention, maxEntries };
	}

	function holding(to: FakeServer, count: number): void {
		for (let index = 0; index < count; index += 1)
			to.append(topic, new Uint8Array([index]), 0);
	}

	it("admits an emit to a topic below its recorded maxEntries", async () => {
		holding(server, 1);
		const capacity = capacityOf(broker, 2);

		const admitted = capacity.admit(topic, eventId);

		expect(await admitted).toBeUndefined();
	});

	it("refuses an emit as full once the topic holds its recorded maxEntries", async () => {
		holding(server, 2);
		const capacity = capacityOf(broker, 2);

		const refusal = await rejectionOf(capacity.admit(topic, eventId));

		expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
	});

	it("admits on the length it read until the read period has passed", async () => {
		holding(server, 1);
		const capacity = capacityOf(broker, 2);
		await capacity.admit(topic, eventId);
		holding(server, 1);
		clock.advance(LENGTH_READ_PERIOD_MS - 1);

		const admitted = capacity.admit(topic, eventId);

		expect(await admitted).toBeUndefined();
	});

	it("reads the length again once the read period has passed", async () => {
		holding(server, 1);
		const capacity = capacityOf(broker, 2);
		await capacity.admit(topic, eventId);
		holding(server, 1);
		clock.advance(LENGTH_READ_PERIOD_MS);

		const refusal = await rejectionOf(capacity.admit(topic, eventId));

		expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
	});

	it("admits an emit to a topic whose recorded retention no longer sets maxEntries", async () => {
		holding(server, 2);
		const capacity = capacityOf(broker, 2);

		capacity.govern(new Map([[topic.key(), recorded()]]));

		expect(await capacity.admit(topic, eventId)).toBeUndefined();
	});

	describe("when the broker caps a topic's entries itself", () => {
		it("admits without reading the topic's length", async () => {
			const capping = new FakeServer();
			holding(capping, 2);
			const capacity = capacityOf(await connected(capping), 2);

			const admitted = capacity.admit(topic, eventId);

			expect(await admitted).toBeUndefined();
		});
	});

	describe("when the broker's connection is down", () => {
		it("refuses the emit as disconnected", async () => {
			const capacity = capacityOf(broker, 2);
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
			const capacity = capacityOf(broker, 2);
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
			holding(server, 2);
			const capacity = capacityOf(broker, 2);
			broker.failLengthReadsWith(failure);
			await rejectionOf(capacity.admit(topic, eventId));
			broker.failLengthReadsWith(undefined);

			const refusal = await rejectionOf(capacity.admit(topic, eventId));

			expect(refusal).toEqual(anError(PublishRefusedError, { reason: "full" }));
		});
	});
});
