import { EventId } from "@joaofnds/flume";
import {
	Broker,
	DeliveredMessage,
	RunningConsumer,
} from "@joaofnds/flume/adapter";
import { consume, Declarer } from "@joaofnds/flume/adapter/testing";

import { ReceivedDelivery } from "../../src/test-support/received-delivery";
import { declaration } from "./declaration";
import { uniqueTestTopic } from "./unique-test-topic";

export class HeldDelivery implements AsyncDisposable {
	readonly token: string;
	readonly message: DeliveredMessage;
	readonly consumer: RunningConsumer;
	private readonly resources: AsyncDisposableStack;

	private constructor(props: {
		readonly token: string;
		readonly message: DeliveredMessage;
		readonly consumer: RunningConsumer;
		readonly resources: AsyncDisposableStack;
	}) {
		this.token = props.token;
		this.message = props.message;
		this.consumer = props.consumer;
		this.resources = props.resources;
	}

	static async through(broker: Broker): Promise<HeldDelivery> {
		await using starting = new AsyncDisposableStack();
		const { topic, token } = uniqueTestTopic();
		const declared = declaration(topic);
		const [sub] = declared.subscriptions;

		await new Declarer(broker.topology).declare(declared);

		const delivery = new ReceivedDelivery();
		const consumer = starting.adopt(
			await consume(broker, sub, delivery.receive),
			(running) => running.stop(),
		);

		await broker.publish(
			topic,
			new Uint8Array([1]),
			new EventId({ producer: "billing", value: "e-1" }),
		);

		return new HeldDelivery({
			token,
			message: await delivery.message,
			consumer,
			resources: starting.move(),
		});
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.resources.disposeAsync();
	}
}
