import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { CancelTimer, Clock } from "../ports/clock";
import { TopologyDriftObservation } from "../ports/probe";
import {
	refusedPermission,
	TopologyReadRefusedError,
} from "../ports/topology-read-refused-error";
import { DeclarationOutcome } from "./declaration-outcome";
import { Declarer } from "./declarer";
import { TopologyEnd } from "./topology-end";

export interface DeclarationWaitOptions {
	readonly clock: Clock;
	/** How long to wait before the declaration's next settle, after `failedSettles` settles that left a subscription waiting. */
	readonly delayMs: (failedSettles: number) => number;
	readonly declarer: Declarer;
	readonly admit: (
		subscription: Subscription,
		recorded: Pick<DeclarationOutcome, "terms" | "retentions">,
	) => Promise<void>;
	readonly end: (end: TopologyEnd) => void;
	readonly refuse: (
		subscription: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	) => void;
	readonly failed: (subscription: Subscription, cause: unknown) => void;
	readonly drifted: (drift: readonly TopologyDriftObservation[]) => void;
}

export class DeclarationWait {
	private cancel?: CancelTimer;
	private stopped = false;
	private failedSettles = 0;

	constructor(private readonly options: DeclarationWaitOptions) {}

	start(waiting: readonly Subscription[]): void {
		if (waiting.length > 0) this.schedule(waiting);
	}

	stop(): void {
		this.stopped = true;
		this.cancel?.();
	}

	private schedule(waiting: readonly Subscription[]): void {
		const delayMs = this.options.delayMs(this.failedSettles);
		this.failedSettles++;
		this.cancel = this.options.clock.after(delayMs, () => {
			void this.reread(waiting);
		});
	}

	private async reread(waiting: readonly Subscription[]): Promise<void> {
		const remaining: Subscription[] = [];
		for (const subscription of waiting)
			if (await this.stillWaiting(subscription)) remaining.push(subscription);

		if (!this.stopped && remaining.length > 0) this.schedule(remaining);
	}

	private async stillWaiting(subscription: Subscription): Promise<boolean> {
		try {
			return await this.admitDeclared(subscription);
		} catch (cause) {
			if (
				cause instanceof InvalidDeclarationError ||
				refusedPermission(cause)
			) {
				this.options.refuse(subscription, cause);
				return false;
			}

			this.options.failed(subscription, cause);
			return true;
		}
	}

	private async admitDeclared(subscription: Subscription): Promise<boolean> {
		const outcome = await this.options.declarer.declareToStart({
			topics: [],
			subscriptions: [subscription],
		});
		this.options.drifted(outcome.drift);
		if (outcome.waiting.length > 0 || outcome.refusedPositions.length > 0)
			return true;

		const [end] = outcome.ended;
		if (end) this.options.end(end);
		else await this.options.admit(subscription, outcome);
		return false;
	}
}
