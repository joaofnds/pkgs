import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { InFlightWork } from "../mechanism/in-flight-work";
import { CancelTimer, Clock } from "../ports/clock";
import { TopologyDriftObservation } from "../ports/probe";
import {
	refusedPermission,
	TopologyReadRefusedError,
} from "../ports/topology-read-refused-error";
import { PositionRefused, Waiting } from "./declaration-settlement";
import { DeclarationSettler } from "./declaration-settler";
import { GoverningSettings } from "./recorded-settings";
import { endOf, TopologyEnd } from "./topology-end";

export type SubscriptionSettler = Pick<
	DeclarationSettler,
	"settleSubscription"
>;

export interface DeclarationWaitOptions {
	readonly clock: Clock;
	readonly keeps: (Waiting | PositionRefused)["kind"];
	readonly handOff: (
		subscription: Subscription,
		settler: SubscriptionSettler,
	) => void;
	readonly delayMs: (failedSettles: number) => number;
	readonly waits: (subscription: Subscription) => boolean;
	readonly admit: (
		subscription: Subscription,
		settings: GoverningSettings,
	) => Promise<void>;
	readonly end: (end: TopologyEnd) => void;
	readonly refuse: (
		subscription: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	) => void;
	readonly failed: (subscription: Subscription, cause: unknown) => void;
	readonly drifted: (drift: readonly TopologyDriftObservation[]) => void;
}

interface Batch {
	readonly waiting: readonly Subscription[];
	readonly settler: SubscriptionSettler;
	readonly failedSettles: number;
}

export class DeclarationWait {
	private readonly timers = new Set<CancelTimer>();
	private readonly inFlight = new InFlightWork();
	private stopped = false;

	constructor(private readonly options: DeclarationWaitOptions) {}

	start(waiting: readonly Subscription[], settler: SubscriptionSettler): void {
		if (!this.stopped && waiting.length > 0)
			this.schedule({ waiting, settler, failedSettles: 0 });
	}

	stop(): void {
		this.stopped = true;

		for (const cancel of this.timers) cancel();

		this.timers.clear();
	}

	drained(signal: AbortSignal): Promise<void> {
		return this.inFlight.drained(signal);
	}

	private schedule(batch: Batch): void {
		const delayMs = this.options.delayMs(batch.failedSettles);
		const cancel = this.options.clock.after(delayMs, () => {
			this.timers.delete(cancel);
			void this.inFlight.track(this.reread(batch));
		});

		this.timers.add(cancel);
	}

	private async reread({
		waiting,
		settler,
		failedSettles,
	}: Batch): Promise<void> {
		const remaining: Subscription[] = [];

		for (const subscription of waiting) {
			if (this.stopped) return;

			if (!this.options.waits(subscription)) continue;

			if (await this.stillWaiting(subscription, settler))
				remaining.push(subscription);
		}

		if (!this.stopped && remaining.length > 0)
			this.schedule({
				waiting: remaining,
				settler,
				failedSettles: failedSettles + 1,
			});
	}

	private async stillWaiting(
		subscription: Subscription,
		settler: SubscriptionSettler,
	): Promise<boolean> {
		try {
			return await this.settle(subscription, settler);
		} catch (cause) {
			if (
				cause instanceof InvalidDeclarationError ||
				refusedPermission(cause)
			) {
				this.options.refuse(subscription, cause);

				return false;
			}

			if (!this.stopped) this.options.failed(subscription, cause);

			return true;
		}
	}

	private async settle(
		subscription: Subscription,
		settler: SubscriptionSettler,
	): Promise<boolean> {
		const settlement = await settler.settleSubscription(subscription);

		switch (settlement.kind) {
			case "declared":
				this.options.drifted(settlement.drift);
				await this.options.admit(subscription, settlement.settings);

				return false;
			case "ended":
				this.options.end(endOf(subscription, settlement));

				return false;
			case this.options.keeps:
				return true;
			default:
				this.options.handOff(subscription, settler);

				return false;
		}
	}
}
