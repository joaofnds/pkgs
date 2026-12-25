import { Clock } from "@joaofnds/flume";

interface Waiting {
	readonly id: string;
	readonly settled: PromiseWithResolvers<void>;
}

export class AcknowledgementBatch {
	private waiting: Waiting[] = [];
	private sending = false;

	constructor(
		private readonly send: (ids: readonly string[]) => Promise<void>,
		private readonly clock: Pick<Clock, "turnEnd">,
	) {}

	acknowledge(id: string): Promise<void> {
		const settled = Promise.withResolvers<void>();

		this.waiting.push({ id, settled });
		if (!this.sending) void this.drain();

		return settled.promise;
	}

	private async drain(): Promise<void> {
		this.sending = true;
		await this.clock.turnEnd();

		while (this.waiting.length > 0) {
			const batch = this.waiting;

			this.waiting = [];

			try {
				await this.send(batch.map(({ id }) => id));
				for (const acknowledgement of batch) acknowledgement.settled.resolve();
			} catch (error) {
				for (const acknowledgement of batch) {
					acknowledgement.settled.reject(error);
				}
			}
		}

		this.sending = false;
	}
}
