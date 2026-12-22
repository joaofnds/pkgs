import {
	BrokerFactory,
	CancelTimer,
	Clock,
	Flume,
	Retention,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

const EMIT_INTERVAL_MS = 500;
const DAY_MS = 86_400_000;

export interface SlowEmitsOptions {
	readonly clock: Clock;
	readonly topic: string;
	/** Has each second's first emit read the topic's length on the control connection. */
	readonly maxEntries?: number;
	readonly broker: BrokerFactory;
}

/** Emits twice a second, slowly enough that a connection's window of publishes in flight takes half a minute to fill. */
export class SlowEmits implements AsyncDisposable {
	private confirmed = false;
	private cancelNext: CancelTimer = () => {};

	private constructor(
		private readonly app: Flume,
		private readonly options: SlowEmitsOptions,
	) {}

	static async start(options: SlowEmitsOptions): Promise<SlowEmits> {
		const app = new Flume({
			namespace: "slow-emits",
			broker: options.broker,
			probe: new FakeProbe(),
		});
		app.topic(options.topic, {
			retention: Retention.window({
				maxAgeMs: DAY_MS,
				maxEntries: options.maxEntries,
			}),
		});
		await app.start();
		await app.emit(options.topic, "first");
		const emits = new SlowEmits(app, options);
		emits.schedule();
		return emits;
	}

	/** Whether the emit that settled last was confirmed. */
	get confirmedLast(): boolean {
		return this.confirmed;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.cancelNext();
		await this.app.stop();
	}

	private schedule(): void {
		this.cancelNext = this.options.clock.after(EMIT_INTERVAL_MS, () => {
			this.app.emit(this.options.topic, "next").then(
				() => {
					this.confirmed = true;
				},
				() => {
					this.confirmed = false;
				},
			);
			this.schedule();
		});
	}
}
