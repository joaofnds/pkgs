import { Subscription } from "../adapter";
import {
	DeclarationWaitOptions,
	SubscriptionRules,
} from "../application/declaration-wait";
import { SubscriptionWait } from "../application/subscription-wait";
import { SubscriptionEnd } from "../application/topology-end";
import { TopologyDriftObservation } from "../ports/probe";

interface FailedReread {
	readonly subscription: Subscription;
	readonly cause: unknown;
}

export class RecordedWait {
	readonly admitted: Subscription[] = [];
	readonly ended: SubscriptionEnd[] = [];
	readonly refused: FailedReread[] = [];
	readonly failed: FailedReread[] = [];
	readonly drift: TopologyDriftObservation[] = [];
	readonly handedOff: {
		readonly wait: SubscriptionWait;
		readonly rules: SubscriptionRules;
	}[] = [];
	readonly endedElsewhere = new Set<Subscription>();
	readonly reports: Pick<
		DeclarationWaitOptions,
		"waits" | "handOff" | "admit" | "end" | "refuse" | "failed" | "drifted"
	> = {
		waits: (subscription) => !this.endedElsewhere.has(subscription),
		handOff: (wait, rules) => {
			this.handedOff.push({ wait, rules });
		},
		admit: async (subscription) => {
			this.admitted.push(subscription);
		},
		end: (end) => {
			this.ended.push(end);
		},
		refuse: (subscription, cause) => {
			this.refused.push({ subscription, cause });
		},
		failed: (subscription, cause) => {
			this.failed.push({ subscription, cause });
		},
		drifted: (observed) => {
			this.drift.push(...observed);
		},
	};
}
