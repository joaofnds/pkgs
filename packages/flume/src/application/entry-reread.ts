import { Topic } from "../domain/topic";
import { CancelTimer, Clock } from "../ports/clock";
import { Declaration } from "../ports/declaration";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { ServerClock } from "./server-clock";
import { TopologyObservation } from "./topology-observation";
import { TopologyObserver } from "./topology-observer";

export interface EntryRereadOptions {
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly observer: TopologyObserver;
	readonly declaration: () => Declaration;
	/** The topics the instance emits to without declaring them. */
	readonly emitted: () => readonly Topic[];
	readonly read: (observation: TopologyObservation) => void;
	readonly failed: (cause: unknown) => void;
}

export class EntryReread {
	private cancel?: CancelTimer;
	private stopped = false;

	constructor(private readonly options: EntryRereadOptions) {}

	start(): void {
		this.schedule();
	}

	stop(): void {
		this.stopped = true;
		this.cancel?.();
	}

	private schedule(): void {
		this.cancel = this.options.clock.after(DECLARATION_REREAD_PERIOD_MS, () => {
			void this.reread();
		});
	}

	private async reread(): Promise<void> {
		const [observed] = await Promise.allSettled([this.observe()]);

		if (this.stopped) return;

		if (observed.status === "fulfilled") this.options.read(observed.value);
		else this.options.failed(observed.reason);
		this.schedule();
	}

	private async observe(): Promise<TopologyObservation> {
		await this.options.serverClock.sample();

		return this.options.observer.observe(
			this.options.declaration(),
			this.options.emitted(),
		);
	}
}
