import { DeclarationMode } from "../application/declaration-mode";
import { DeclarationWaitOptions } from "../application/declaration-wait";
import { TopologyEnd } from "../application/topology-end";
import { Subscription } from "../index";
import { TopologyDriftObservation } from "../ports/probe";

interface FailedSettle {
	readonly subscription: Subscription;
	readonly cause: unknown;
}

export class RecordedWait {
	readonly admitted: Subscription[] = [];
	readonly ended: TopologyEnd[] = [];
	readonly refused: FailedSettle[] = [];
	readonly failed: FailedSettle[] = [];
	readonly drift: TopologyDriftObservation[] = [];
	readonly handedOff: {
		readonly subscription: Subscription;
		readonly mode: DeclarationMode;
	}[] = [];
	readonly endedElsewhere = new Set<Subscription>();
	readonly reports: Pick<
		DeclarationWaitOptions,
		"waits" | "handOff" | "admit" | "end" | "refuse" | "failed" | "drifted"
	> = {
		waits: (subscription) => !this.endedElsewhere.has(subscription),
		handOff: (subscription, mode) => {
			this.handedOff.push({ subscription, mode });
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
