import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { TopologyDriftObservation } from "../ports/probe";
import { Declarer } from "./declarer";

export const DECLARATION_REREAD_PERIOD_MS = 60_000;

export interface DeclarationWaitOptions {
	readonly clock: Clock;
	readonly declarer: Declarer;
	readonly admit: (subscription: Subscription) => Promise<void>;
	readonly lose: (subscription: Subscription) => void;
	readonly drifted: (drift: readonly TopologyDriftObservation[]) => void;
}

export class DeclarationWait {
	private cancel?: CancelTimer;
	private stopped = false;

	constructor(private readonly options: DeclarationWaitOptions) {}

	start(waiting: readonly Subscription[]): void {
		if (waiting.length > 0) this.schedule(waiting);
	}

	stop(): void {
		this.stopped = true;
		this.cancel?.();
	}

	private schedule(waiting: readonly Subscription[]): void {
		this.cancel = this.options.clock.after(DECLARATION_REREAD_PERIOD_MS, () => {
			void this.reread(waiting);
		});
	}

	private async reread(waiting: readonly Subscription[]): Promise<void> {
		const remaining = await this.admitDeclared(waiting).catch(() => waiting);
		if (!this.stopped && remaining.length > 0) this.schedule(remaining);
	}

	private async admitDeclared(
		waiting: readonly Subscription[],
	): Promise<readonly Subscription[]> {
		const outcome = await this.options.declarer.declare({
			topics: [],
			subscriptions: waiting,
		});
		this.options.drifted(outcome.drift);

		for (const subscription of waiting) {
			if (outcome.waiting.includes(subscription)) continue;

			if (outcome.lost.includes(subscription)) this.options.lose(subscription);
			else await this.options.admit(subscription);
		}
		return outcome.waiting;
	}
}
