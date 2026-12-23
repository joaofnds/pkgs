import {
	Broker,
	DeliveredMessage,
	EventId,
	ParkingAddress,
	RunningConsumer,
} from "@joaofnds/flume";
import { consume, Declarer } from "@joaofnds/flume/testing";
import { ReceivedDelivery } from "../../src/test-support/received-delivery";
import { declaration } from "./declaration";
import { uniqueTestTopic } from "./unique-test-topic";

export class HeldDelivery implements AsyncDisposable {
	readonly token: string;
	readonly message: DeliveredMessage;
	readonly destination: ParkingAddress;
	readonly consumer: RunningConsumer;

	private constructor(props: {
		readonly token: string;
		readonly message: DeliveredMessage;
		readonly destination: ParkingAddress;
		readonly consumer: RunningConsumer;
	}) {
		this.token = props.token;
		this.message = props.message;
		this.destination = props.destination;
		this.consumer = props.consumer;
	}

	static async through(broker: Broker): Promise<HeldDelivery> {
		const { topic, token } = uniqueTestTopic();
		const declared = declaration(topic);
		const [sub] = declared.subscriptions;

		await new Declarer(broker.topology).declare(declared);

		const delivery = new ReceivedDelivery();
		const consumer = await consume(broker, sub, delivery.receive);

		await broker.publish(
			topic,
			new Uint8Array([1]),
			new EventId({ producer: "billing", value: "e-1" }),
		);

		return new HeldDelivery({
			token,
			message: await delivery.message,
			destination: sub.parkingAddress(),
			consumer,
		});
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.consumer.stop();
	}
}
