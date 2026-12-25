import { Subscription } from "../domain/subscription";
import { InFlightWork } from "../mechanism/in-flight-work";
import { CancelTimer, Clock } from "../ports/clock";
import { TopologyDriftObservation, WaitReason } from "../ports/probe";
import {
	PermissionRefusal,
	refusedPermission,
} from "../ports/refused-permission";
import { DeclarationRules } from "./declaration-rules";
import { GoverningSettings } from "./recorded-settings";
import { SubscriptionWait } from "./subscription-wait";
import { SubscriptionEnd } from "./topology-end";

export type SubscriptionRules = Pick<DeclarationRules, "applyToSubscription">;

export interface DeclarationWaitOptions {
	readonly clock: Clock;
	readonly keeps: WaitReason;
	readonly handOff: (wait: SubscriptionWait, rules: SubscriptionRules) => void;
	readonly delayMs: (rereads: number) => number;
	readonly waits: (subscription: Subscription) => boolean;
	readonly admit: (
		subscription: Subscription,
		settings: GoverningSettings,
	) => Promise<void>;
	readonly end: (end: SubscriptionEnd) => void;
	readonly refuse: (
		subscription: Subscription,
		cause: PermissionRefusal,
	) => void;
	readonly failed: (subscription: Subscription, cause: unknown) => void;
	readonly drifted: (drift: readonly TopologyDriftObservation[]) => void;
}

interface Batch {
	readonly waiting: readonly Subscription[];
	readonly rules: SubscriptionRules;
	readonly rereads: number;
}

export class DeclarationWait {
	private readonly timers = new Set<CancelTimer>();
	private readonly inFlight = new InFlightWork();
	private stopped = false;

	constructor(private readonly options: DeclarationWaitOptions) {}

	start(waits: readonly SubscriptionWait[], rules: SubscriptionRules): void {
		const waiting = waits
			.filter(({ state }) => state.reason === this.options.keeps)
			.map(({ subscription }) => subscription);

		if (!this.stopped && waiting.length > 0) {
			this.schedule({ waiting, rules, rereads: 0 });
		}
	}

	stop(): void {
		this.stopped = true;
		for (const cancel of this.timers) cancel();
	}

	drained(signal: AbortSignal): Promise<void> {
		return this.inFlight.drained(signal);
	}

	private schedule(batch: Batch): void {
		const delayMs = this.options.delayMs(batch.rereads);
		const cancel = this.options.clock.after(delayMs, () => {
			this.timers.delete(cancel);
			void this.inFlight.track(this.rereadEach(batch));
		});

		this.timers.add(cancel);
	}

	private async rereadEach({ waiting, rules, rereads }: Batch): Promise<void> {
		const remaining: Subscription[] = [];

		for (const subscription of waiting) {
			if (this.stopped) return;

			if (!this.options.waits(subscription)) continue;

			if (await this.stillWaiting(subscription, rules)) {
				remaining.push(subscription);
			}
		}

		if (!this.stopped && remaining.length > 0) {
			this.schedule({
				waiting: remaining,
				rules,
				rereads: rereads + 1,
			});
		}
	}

	private async stillWaiting(
		subscription: Subscription,
		rules: SubscriptionRules,
	): Promise<boolean> {
		try {
			return await this.reread(subscription, rules);
		} catch (cause) {
			if (refusedPermission(cause)) {
				this.options.refuse(subscription, cause);
				return false;
			}

			if (!this.stopped) this.options.failed(subscription, cause);

			return true;
		}
	}

	private async reread(
		subscription: Subscription,
		rules: SubscriptionRules,
	): Promise<boolean> {
		const outcome = await rules.applyToSubscription(subscription);
		switch (outcome.kind) {
			case "declared":
				this.options.drifted(outcome.drift);

				await this.options.admit(subscription, outcome.settings);

				return false;
			case "ended":
				this.options.end({ subscription, ending: outcome.ending });

				return false;
			case "waiting":
				if (outcome.state.reason === this.options.keeps) return true;

				this.options.handOff({ subscription, state: outcome.state }, rules);

				return false;
		}
	}
}
