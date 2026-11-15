import { DeliveredMessage, Topic } from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { BrokerProbe } from "./broker-probe";
import { ConsumerEndedError } from "./consumer-ended-error";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { subjectFor } from "./subject";

export interface ConnectionClosure {
	isClosed(): boolean;
	closed(): Promise<unknown>;
}

export class ConsumerDrain {
	constructor(
		private readonly probe: BrokerProbe,
		private readonly concurrency: number,
		private readonly connection: ConnectionClosure,
		private readonly stopRequested: () => boolean,
	) {}

	async drain(
		source: AsyncIterable<JsMsg>,
		topic: Topic,
		durable: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<void> {
		let reported = false;
		const reportStop = (error: unknown) => {
			if (reported || this.stopRequested()) return;

			reported = true;
			this.probe.consumerStopped({
				subject: subjectFor(topic.name),
				durable,
				error,
			});
		};

		void this.connection.closed().then((cause) => {
			reportStop(cause instanceof Error ? cause : new ConsumerEndedError());
		});

		const inFlight = new Set<Promise<void>>();
		let failure: unknown;

		try {
			for await (const msg of source) {
				const task = this.handle(msg, topic, deliver);
				inFlight.add(task);
				task.finally(() => inFlight.delete(task));
				if (inFlight.size >= this.concurrency) {
					await Promise.race(inFlight);
				}
			}
		} catch (error) {
			// never rethrown: drain() is un-awaited, so a rethrow becomes an unhandled rejection
			failure = error;
		}

		if (!this.connection.isClosed()) {
			reportStop(failure ?? new ConsumerEndedError());
		}

		await Promise.allSettled(inFlight);
	}

	private async handle(
		msg: JsMsg,
		topic: Topic,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<void> {
		try {
			await deliver(new NatsDeliveredMessage(msg, topic));
		} catch (error) {
			this.probe.deliveryFailed(error);
		}
	}
}
