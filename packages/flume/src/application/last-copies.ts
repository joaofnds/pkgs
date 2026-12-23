import { DeliveredMessage } from "../ports/consumer";

export type Attempt = (lastCopy: () => DeliveredMessage) => Promise<void>;

export class LastCopies {
	private readonly running = new Map<string, DeliveredMessage>();

	async runUnlessRunning(
		msg: DeliveredMessage,
		attempt: Attempt,
	): Promise<void> {
		const repeated = this.running.has(msg.id);

		this.running.set(msg.id, msg);

		if (repeated) return;

		try {
			await attempt(() => this.running.get(msg.id) ?? msg);
		} finally {
			this.running.delete(msg.id);
		}
	}
}
