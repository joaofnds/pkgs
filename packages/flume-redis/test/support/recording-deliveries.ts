import { SystemClock } from "@joaofnds/flume";
import { DeliveredMessage } from "@joaofnds/flume/adapter";
import { pollUntil } from "@joaofnds/flume-test-support";

export class RecordingDeliveries {
	readonly messages: DeliveredMessage[] = [];

	readonly deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
	};

	get ids(): string[] {
		return this.messages.map(({ id }) => id);
	}

	async untilCount(
		count: number,
		{ withinMs }: { readonly withinMs: number } = { withinMs: 10_000 },
	): Promise<void> {
		await pollUntil(
			`${count} deliveries arrive`,
			() => this.messages.length === count,
			withinMs,
			new SystemClock(),
		);
	}
}
