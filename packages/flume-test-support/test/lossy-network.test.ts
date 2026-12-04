import { beforeEach, describe, expect, it } from "bun:test";
import {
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
import { FakeClock, RecordingHandler } from "@joaofnds/flume/testing";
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
	let delivered: DeliveredMessage[];
	let running: RunningConsumer;

	beforeEach(async () => {
		const clock = new FakeClock();
		const broker = new LossyNetwork(clock).broker("0000000000000001");
		delivered = [];
		running = await broker.consume(sub, async (message) => {
			delivered.push(message);
		});
		await broker.publish(
			topic,
			Uint8Array.of(1),
			new EventId({ producer: "billing", value: "order-42" }),
		);
		clock.advance(0);
	});

	it("parks a delivery to its subscription's parking topic", async () => {
		const [delivery] = delivered;

		const parked = delivery.park(sub.parkingAddress(), delivery.body);

		expect(await parked).toBeUndefined();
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
