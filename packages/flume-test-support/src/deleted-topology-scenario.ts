import {
	BrokerFactory,
	Clock,
	JsonCodec,
	Random,
	SubscriptionState,
} from "@joaofnds/flume";

import { DeliveryLedger } from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { LedgerDestination } from "./ledger-destination";
import { LedgerCounts } from "./ledger-evidence";
import { LedgerInstance } from "./ledger-instance";
import { pollUntil } from "./poll-until";
import { QUIET_MS } from "./quiet-window";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";
import { subscriptionStateOf } from "./subscription-state-of";
import { unknownGapsOf } from "./unknown-gaps";

export interface DeletedTopologyControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly broker: BrokerFactory;
	deleteTopology(): Promise<void>;
}

export interface DeletedTopologyEvidence {
	readonly state: SubscriptionState;
	readonly unknownGaps: number;
	readonly before: LedgerCounts;
}

const BEFORE = "before";
const SUBSCRIPTION = "receipt";

export async function deletedTopologyScenario(
	controls: DeletedTopologyControls,
): Promise<DeletedTopologyEvidence> {
	return new DeletedTopologyRun(controls).result();
}

class DeletedTopologyRun {
	private readonly ledger: DeliveryLedger;
	private readonly journal = new MemoryEffectJournal();
	private app?: LedgerInstance;

	constructor(private readonly controls: DeletedTopologyControls) {
		this.ledger = new DeliveryLedger(controls);
	}

	result(): Promise<DeletedTopologyEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[async () => this.app?.flume.stop()],
		);
	}

	private async run(): Promise<DeletedTopologyEvidence> {
		const { topic, settleWithinMs } = this.controls;
		const app = this.ledger.instance({
			namespace: "deleted-topology",
			broker: this.controls.broker,
			codec: new JsonCodec(),
		});
		const destination = this.subscribe(app);

		await app.flume.start();
		this.app = app;
		await app.emit({ topic, key: BEFORE });
		await pollUntil(
			`the subscription takes the ${BEFORE} event to its effect`,
			() => this.journal.records(BEFORE).length > 0,
			settleWithinMs,
			this.controls.clock,
		);

		await this.controls.deleteTopology();
		await pollUntil(
			"the subscription ends",
			() => subscriptionStateOf(app, destination).status === "terminal",
			settleWithinMs,
			this.controls.clock,
		);
		await pollUntil(
			"the subscription reports a gap of unknown size",
			() => unknownGapsOf(app, destination) > 0,
			settleWithinMs,
			this.controls.clock,
		);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });

		return {
			state: subscriptionStateOf(app, destination),
			unknownGaps: unknownGapsOf(app, destination),
			before: this.ledger.counts(destination, BEFORE),
		};
	}

	private subscribe(app: LedgerInstance): LedgerDestination {
		app.flume.topic(this.controls.topic);
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal: this.journal,
		});
	}
}
