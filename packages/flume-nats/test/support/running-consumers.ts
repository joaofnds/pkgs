import {
	Broker,
	DeliveredMessage,
	RunningConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { consume } from "@joaofnds/flume/adapter/testing";

export class RunningConsumers implements AsyncDisposable {
	private readonly running: RunningConsumer[] = [];

	async consume(
		broker: Broker,
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return this.adopt(await consume(broker, sub, deliver));
	}

	adopt<T extends RunningConsumer>(consumer: T): T {
		this.running.push(consumer);
		return consumer;
	}

	async stop(): Promise<void> {
		await Promise.all(
			this.running.splice(0).map((consumer) => consumer.stop()),
		);
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}
}
