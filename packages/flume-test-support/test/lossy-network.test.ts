import { beforeEach, describe, expect, it } from "bun:test";
import {
	type Broker,
	BrokerAlreadyAttachedError,
	BrokerNotAttachedError,
	type DeliveredMessage,
	DeliveryMode,
	EventId,
	ParkingAddress,
	RetryPolicy,
	type RunningConsumer,
	SettlementUnconfirmedError,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	FakeClock,
	FakeRandom,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { ForeignParkingDestinationError } from "../src/foreign-parking-destination-error";
import { LossyNetwork } from "../src/lossy-network";
import { rejectionOf } from "./rejection-of";

describe(LossyNetwork, () => {
	const topic = new Topic("orders");
	const sub = new Subscription({
		topic,
		namespace: "billing",
		name: "charge",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	let clock: FakeClock;
	let broker: Broker;
	let delivered: DeliveredMessage[];
	let running: RunningConsumer;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = new LossyNetwork(clock).broker();
		broker.attach({
			id: "0000000000000001",
			clock,
			random: new FakeRandom(),
		});
		delivered = [];
		running = await broker.consume(sub, async (message) => {
			delivered.push(message);
		});
		await broker.publish(topic, Uint8Array.of(1), eventId);
		clock.advance(0);
	});

	it("parks a delivery to its subscription's parking topic", async () => {
		const [delivery] = delivered;

		const parked = delivery.park(sub.parkingAddress(), delivery.body);

		expect(await parked).toBeUndefined();
	});

	it("refuses a second attachment, naming the instance it is attached to", () => {
		const second = () =>
			broker.attach({
				id: "0000000000000002",
				clock,
				random: new FakeRandom(),
			});

		expect(second).toThrow(
			expect.objectContaining({
				constructor: BrokerAlreadyAttachedError,
				instanceId: "0000000000000001",
			}),
		);
	});

	describe("when not attached", () => {
		const unattached = () => new LossyNetwork(new FakeClock()).broker();

		it("refuses a publish", async () => {
			const publishing = unattached().publish(topic, Uint8Array.of(1), eventId);

			expect(await rejectionOf(publishing)).toBeInstanceOf(
				BrokerNotAttachedError,
			);
		});

		it("refuses a consumer", async () => {
			const consuming = unattached().consume(sub, async () => {});

			expect(await rejectionOf(consuming)).toBeInstanceOf(
				BrokerNotAttachedError,
			);
		});
	});

	describe("when parking is refused", () => {
		it("refuses a delivery whose consumer stopped as unconfirmed settlement", async () => {
			const [delivery] = delivered;
			await running.stop();

			const parked = delivery.park(sub.parkingAddress(), delivery.body);

			expect(await rejectionOf(parked)).toBeInstanceOf(
				SettlementUnconfirmedError,
			);
		});

		it("refuses a destination other than the subscription's parking address", async () => {
			const [delivery] = delivered;
			const foreign = new ParkingAddress({
				topic,
				namespace: "billing",
				subscription: "another",
				delivery: DeliveryMode.Competing,
			});

			const parked = delivery.park(foreign, delivery.body);

			expect(await rejectionOf(parked)).toEqual(
				expect.objectContaining({
					constructor: ForeignParkingDestinationError,
					destination: "orders",
				}),
			);
		});
	});
});
