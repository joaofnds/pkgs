import { DeliveredMessage } from "../ports/consumer";

export type Attempt = (lastCopy: () => DeliveredMessage) => Promise<void>;

interface Copies {
	last: DeliveredMessage;
}

export class LastCopies {
	private readonly running = new Map<string, Copies>();

	async runUnlessRunning(
		msg: DeliveredMessage,
		attempt: Attempt,
	): Promise<void> {
		const running = this.running.get(msg.id);
		if (running !== undefined) {
			running.last = msg;
			return;
		}

		const copies: Copies = { last: msg };

		this.running.set(msg.id, copies);

		try {
			await attempt(() => copies.last);
		} finally {
			this.running.delete(msg.id);
		}
	}
}
