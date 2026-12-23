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
	readonly maxEntries?: number;
	readonly broker: BrokerFactory;
}

export class SlowEmits implements AsyncDisposable {
	private confirmed = false;
	private cancelNext: CancelTimer = () => {};

	private constructor(
		private readonly app: Flume,
		private readonly options: SlowEmitsOptions,
		private readonly resources: AsyncDisposableStack,
	) {}

	static async start(options: SlowEmitsOptions): Promise<SlowEmits> {
		await using starting = new AsyncDisposableStack();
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
		starting.defer(() => app.stop());
		await app.start();
		await app.emit(options.topic, "first");

		const emits = new SlowEmits(app, options, starting.move());

		emits.schedule();

		return emits;
	}

	get confirmedLast(): boolean {
		return this.confirmed;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.cancelNext();
		await this.resources.disposeAsync();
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
