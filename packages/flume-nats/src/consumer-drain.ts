import { DeliveredMessage } from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { BrokerProbe } from "./broker-probe";
import { ConsumerEndedError } from "./consumer-ended-error";
import { ConsumerAddress } from "./nats-address";
import { NatsDeliveredMessage } from "./nats-delivered-message";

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
		address: Omit<ConsumerAddress, "stream">,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<void> {
		let reported = false;
		const reportStop = (error: unknown) => {
			if (reported || this.stopRequested()) return;

			reported = true;
			this.probe.consumerStopped({
				subject: address.subject,
				durable: address.durable,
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
				const task = this.handle(msg, address, deliver);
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
		{ topic, instanceId }: Omit<ConsumerAddress, "stream">,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<void> {
		try {
			await deliver(new NatsDeliveredMessage(msg, topic, instanceId));
		} catch (error) {
			this.probe.deliveryFailed(error);
		}
	}
}
