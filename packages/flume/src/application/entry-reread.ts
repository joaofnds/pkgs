import { CancelTimer, Clock } from "../ports/clock";
import { Declaration } from "../ports/declaration";
import { TopologyDriftObservation } from "../ports/probe";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { Declarer } from "./declarer";

export interface EntryRereadOptions {
	readonly clock: Clock;
	readonly declarer: Declarer;
	readonly declaration: () => Declaration;
	readonly read: (drift: readonly TopologyDriftObservation[]) => void;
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
			(drift) => this.options.read(drift),
			() => {},
		);
		if (!this.stopped) this.schedule();
	}
}
