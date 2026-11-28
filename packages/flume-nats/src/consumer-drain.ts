import { DeliveredMessage } from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { ConsumerAddress } from "./nats-address";
import { NatsDeliveredMessage } from "./nats-delivered-message";

export class ConsumerDrain {
	constructor(
		private readonly probe: GuardedBrokerProbe,
		private readonly concurrency: number,
	) {}

	async drain(
		source: AsyncIterable<JsMsg>,
		address: Omit<ConsumerAddress, "stream">,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		ending: AbortSignal,
	): Promise<void> {
		let active = 0;
		let wake: (() => void) | undefined;
		const release = () => wake?.();
		ending.addEventListener("abort", release, { once: true });
		try {
			for await (const msg of source) {
				// The SDK queues its final stop behind buffered messages. Keep
				// advancing the iterator after cancellation to release that stop.
				if (ending.aborted) continue;

				active += 1;
				void this.handle(msg, address, deliver).finally(() => {
					active -= 1;
					release();
				});
				if (active === this.concurrency && !ending.aborted) {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					wake = undefined;
				}
			}
		} finally {
			ending.removeEventListener("abort", release);
		}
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
