import { CancelTimer, Clock } from "../ports/clock";
import { Declaration } from "../ports/declaration";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { Declarer } from "./declarer";
import { TopologyObservation } from "./topology-observation";

export interface EntryRereadOptions {
	readonly clock: Clock;
	readonly declarer: Declarer;
	readonly declaration: () => Declaration;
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
		await this.options.declarer.observe(this.options.declaration()).then(
			(observation) => this.options.read(observation),
			(cause: unknown) => this.options.failed(cause),
		);
		if (!this.stopped) this.schedule();
	}
}
