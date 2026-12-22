import {
	Clock,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
} from "@joaofnds/flume";
import { LedgerInstance } from "./delivery-ledger";

const EMIT_INTERVAL_MS = 20;

export interface SteadyLoad {
	readonly topic: string;
	/** Whether the broker may lose an emit it never confirmed. */
	readonly allowLoss: boolean;
}

/** Emits a new key every few milliseconds until stopped, and settles every emit it started. */
export class SteadyProducer {
	readonly keys: string[] = [];
	/** Each emit's failure that came from something other than the publish, handled as the emit starts so a refusal never goes unhandled. */
	private readonly failures: Promise<readonly unknown[]>[] = [];
	private readonly stopped = Promise.withResolvers<void>();
	private readonly running: Promise<void>;
	private stopping?: Promise<readonly unknown[]>;

	constructor(
		private readonly app: LedgerInstance,
		private readonly load: SteadyLoad,
		private readonly clock: Clock,
	) {
		this.running = this.produce();
	}

	/** Stops producing, settles every emit, and returns each emit's failure that came from something other than the publish. */
	stop(): Promise<readonly unknown[]> {
		this.stopping ??= this.settle();
		return this.stopping;
	}

	private async settle(): Promise<readonly unknown[]> {
		this.stopped.resolve();
		await this.running;
		return (await Promise.all(this.failures)).flat();
	}

	private async produce(): Promise<void> {
		const { topic, allowLoss } = this.load;
		let producing = true;
		void this.stopped.promise.then(() => {
			producing = false;
		});
		while (producing) {
			const key = `e${this.keys.length}`;
			this.keys.push(key);
			this.failures.push(
				this.app
					.emit({ topic, key }, { allowRedelivery: true, allowLoss })
					.then(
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

function isPublishFailure(error: unknown): boolean {
	return (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	);
}
