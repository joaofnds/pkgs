import { Clock, isPublishFailure } from "@joaofnds/flume";
import { LedgerInstance } from "./ledger-instance";

const EMIT_INTERVAL_MS = 20;

export class SteadyProducer {
	private readonly emitted: string[] = [];
	/** Handled as the emit starts, so a refusal never goes unhandled. */
	private readonly failures: Promise<readonly unknown[]>[] = [];
	private readonly stopped = Promise.withResolvers<void>();
	private readonly running: Promise<void>;
	private stopping?: Promise<readonly unknown[]>;

	constructor(
		private readonly app: LedgerInstance,
		private readonly topic: string,
		private readonly clock: Clock,
	) {
		this.running = this.produce();
	}

	get keys(): readonly string[] {
		return this.emitted;
	}

	stop(): Promise<readonly unknown[]> {
		this.stopping ??= this.settle();
		return this.stopping;
	}

	async finish(): Promise<void> {
		const failures = await this.stop();
		if (failures.length > 0)
			throw new AggregateError(
				failures,
				"emits failed for a reason other than the publish",
			);
	}

	private async settle(): Promise<readonly unknown[]> {
		this.stopped.resolve();
		await this.running;

		return (await Promise.all(this.failures)).flat();
	}

	private async produce(): Promise<void> {
		let producing = true;

		void this.stopped.promise.then(() => {
			producing = false;
		});

		while (producing) {
			const key = `e${this.emitted.length}`;

			this.emitted.push(key);
			this.failures.push(
				this.app.emit({ topic: this.topic, key }).then(
					() => [],
					(error: unknown) => (isPublishFailure(error) ? [] : [error]),
				),
			);

			const interval = Promise.withResolvers<void>();
			const cancel = this.clock.after(EMIT_INTERVAL_MS, interval.resolve);

			await Promise.race([this.stopped.promise, interval.promise]);
			cancel();
		}
	}
}
