interface Waiting {
	readonly id: string;
	readonly settled: PromiseWithResolvers<void>;
}

export class AcknowledgementBatch {
	private waiting: Waiting[] = [];
	private sending = false;

	constructor(
		private readonly send: (ids: readonly string[]) => Promise<void>,
	) {}

	acknowledge(id: string): Promise<void> {
		const settled = Promise.withResolvers<void>();

		this.waiting.push({ id, settled });
		if (!this.sending) void this.drain();

		return settled.promise;
	}

	private async drain(): Promise<void> {
		this.sending = true;

		while (this.waiting.length > 0) {
			const batch = this.waiting;

			this.waiting = [];

			try {
				await this.send(batch.map(({ id }) => id));
				for (const { settled } of batch) settled.resolve();
			} catch (error) {
				for (const { settled } of batch) settled.reject(error);
			}
		}

		this.sending = false;
	}
}
