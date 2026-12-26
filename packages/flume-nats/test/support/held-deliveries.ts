import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { DeliveredMessage } from "@joaofnds/flume/adapter";

const systemClock = new SystemClock();

export class HeldDeliveries implements Disposable {
	readonly messages: DeliveredMessage[] = [];
	private readonly released = Promise.withResolvers<void>();

	readonly hold = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await this.released.promise;
	};

	held(count: number): Promise<void> {
		return pollUntil(
			`${count} deliveries are held`,
			() => this.messages.length >= count,
			10_000,
			systemClock,
		);
	}

	release(): void {
		this.released.resolve();
	}

	[Symbol.dispose](): void {
		this.release();
	}
}
