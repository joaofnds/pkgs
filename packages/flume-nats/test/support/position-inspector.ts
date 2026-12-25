import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { ConsumerInfo, JetStreamManager } from "@nats-io/jetstream";

const systemClock = new SystemClock();

export class PositionInspector {
	constructor(
		private readonly manager: JetStreamManager,
		private readonly position: {
			readonly stream: string;
			readonly consumer: string;
		},
	) {}

	info(): Promise<ConsumerInfo> {
		const { stream, consumer } = this.position;

		return this.manager.consumers.info(stream, consumer);
	}

	async ackPending(): Promise<number> {
		const info = await this.info();
		return info.num_ack_pending;
	}

	untilPulled(): Promise<void> {
		return pollUntil(
			"a pull waits on the server",
			async () => {
				const info = await this.info();

				return info.num_waiting === 1;
			},
			5_000,
			systemClock,
		);
	}
}
