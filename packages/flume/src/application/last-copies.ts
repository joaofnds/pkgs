import { DeliveredMessage } from "../ports/consumer";

export type Attempt = (lastCopy: () => DeliveredMessage) => Promise<void>;

export class LastCopies {
	private readonly running = new Map<
		string,
		(redelivered: DeliveredMessage) => void
	>();

	async runUnlessRunning(
		msg: DeliveredMessage,
		attempt: Attempt,
	): Promise<void> {
		const replaceLast = this.running.get(msg.id);
		if (replaceLast !== undefined) {
			replaceLast(msg);
			return;
		}

		let last = msg;

		this.running.set(msg.id, (redelivered) => {
			last = redelivered;
		});

		try {
			await attempt(() => last);
		} finally {
			this.running.delete(msg.id);
		}
	}
}
