import { Topic } from "../domain/topic";
import { jitteredPeriodMs } from "../mechanism/jittered-period";
import { CancelTimer, Clock } from "../ports/clock";
import { Declaration } from "../ports/declaration";
import { Random } from "../ports/random";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { TopologyObservation } from "./topology-observation";
import { TopologyObserver } from "./topology-observer";

export interface EntryRereadOptions {
	readonly clock: Clock;
	readonly random: Random;
	readonly observer: TopologyObserver;
	readonly declaration: () => Declaration;
	readonly emitted: () => readonly Topic[];
	readonly read: (observation: TopologyObservation) => void;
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
		const { clock, random } = this.options;

		this.cancel = clock.after(
			jitteredPeriodMs(random, DECLARATION_REREAD_PERIOD_MS),
			() => void this.reread(),
		);
	}

	private async reread(): Promise<void> {
		const { observer, declaration, emitted, read } = this.options;
		const observation = await observer.observe(declaration(), emitted());

		if (this.stopped) return;

		read(observation);

		this.schedule();
	}
}
