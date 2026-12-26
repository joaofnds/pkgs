import { EventId, SystemClock, Topic } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { Broker, RunningConsumer } from "@joaofnds/flume/adapter";

import { ServerFault, ServerFaults } from "../server-faults";
import { DeliveryGate } from "./delivery-gate";
import { BrokerSetup, OpenedBrokers } from "./opened-brokers";

export class GatedSubscription implements Disposable {
	readonly broker: Broker;
	readonly consumer: RunningConsumer;
	readonly failures: unknown[] = [];
	private readonly topic: Topic;
	private readonly gate: DeliveryGate;
	private readonly systemClock = new SystemClock();

	private constructor(props: {
		readonly broker: Broker;
		readonly consumer: RunningConsumer;
		readonly topic: Topic;
		readonly gate: DeliveryGate;
	}) {
		this.broker = props.broker;
		this.consumer = props.consumer;
		this.topic = props.topic;
		this.gate = props.gate;
		this.consumer.lifetime.observeReadFailures((cause) =>
			this.failures.push(cause),
		);
	}

	static async start(
		brokers: OpenedBrokers,
		setup: BrokerSetup,
	): Promise<GatedSubscription> {
		const { topic, broker, sub } = await brokers.declare({
			...setup,
			slots: 1,
		});
		const gate = new DeliveryGate();
		const consumer = await brokers.consume(broker, sub, gate.deliver);

		return new GatedSubscription({ broker, consumer, topic, gate });
	}

	get received(): readonly Uint8Array[] {
		return this.gate.deliveries.messages.map(({ body }) => body);
	}

	get status(): string {
		return this.consumer.lifetime.state.status;
	}

	async publish(body: number): Promise<void> {
		await this.broker.publish(
			this.topic,
			new Uint8Array([body]),
			new EventId({ producer: "billing", value: `e-${body}` }),
		);
	}

	async holdFirst(): Promise<void> {
		await this.publish(1);
		await this.untilReceived(1);
	}

	async readFromBusyServer(faults: ServerFaults): Promise<ServerFault> {
		await this.holdFirst();

		await using holding = new AsyncDisposableStack();
		const fault = holding.use(await faults.busyScript());
		this.release();
		await this.untilReadFails();
		holding.move();

		return fault;
	}

	release(): void {
		this.gate.release();
	}

	open(): void {
		this.gate.open();
	}

	async untilReceived(count: number): Promise<void> {
		await this.gate.deliveries.untilCount(count);
	}

	async untilReadFails(): Promise<void> {
		await this.untilReadsFailed(this.failures.length + 1);
	}

	async untilReadsFailed(count: number): Promise<void> {
		await this.until(
			`${count} failed reads are reported`,
			() => this.failures.length >= count,
		);
	}

	async until(condition: string, met: () => boolean): Promise<void> {
		await pollUntil(condition, met, 10_000, this.systemClock);
	}

	[Symbol.dispose](): void {
		this.open();
	}
}
