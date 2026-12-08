import {
	BrokerFactory,
	ConsumerState,
	DeliveryMode,
	JsonCodec,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import {
	DeliveryLedger,
	LedgerCounts,
	LedgerInstance,
} from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";

export interface DeletedTopologyControls {
	/** The topic whose stream and group the run deletes, and a topic it leaves in place. */
	readonly topics: { readonly deleted: string; readonly kept: string };
	/** How long each step may take. */
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly positions: BroadcastPositions;
	readonly broker: BrokerFactory;
	/** Deletes the topic's stream and its subscription's group on the broker, apart from flume. */
	deleteTopology(topic: string): Promise<void>;
}

export interface DeletedTopologyEvidence {
	/** How the subscription ended. */
	readonly state: ConsumerState;
	/** How many gaps of unknown size the subscription reports once it ended. */
	readonly unknownGaps: number;
	/** An event it took before the deletion. */
	readonly before: LedgerCounts;
}

const BEFORE = "before";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const QUIET_MS = 1_000;

/** Deletes a running subscription's stream and group outside flume, and requires the subscription to end as lost and report a gap of unknown size, while a broadcast subscription on another topic keeps its position. */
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
		this.ledger = new DeliveryLedger({
			clock: new SystemClock(),
			random: new SystemRandom(),
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<DeletedTopologyEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[async () => this.app?.flume.stop()],
		);
	}

	private async run(): Promise<DeletedTopologyEvidence> {
		const { settleWithinMs } = this.controls;
		const topic = this.controls.topics.deleted;
		const app = this.ledger.instance({
			namespace: "deleted-topology",
			broker: this.controls.broker,
			codec: new JsonCodec(),
		});
		const destination = this.subscribe(app);
		const cache = this.subscribeKept(app);
		await app.flume.start();
		this.app = app;
		await app.emit({ topic, key: BEFORE });
		await pollUntil(
			`the subscription takes the ${BEFORE} event to its effect`,
			() => this.journal.records(BEFORE).length > 0,
			settleWithinMs,
		);

		await this.controls.deleteTopology(topic);
		await pollUntil(
			"the subscription ends",
			() => this.stateOf(app).status === "terminal",
			settleWithinMs,
		);
		await pollUntil(
			"the subscription reports a gap of unknown size",
			() => this.unknownGaps(app) > 0,
			settleWithinMs,
		);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });
		await requireBroadcastPositionKept(this.controls.positions, app, cache);

		return {
			state: this.stateOf(app),
			unknownGaps: this.unknownGaps(app),
			before: this.ledger.counts(destination, BEFORE),
		};
	}

	private stateOf(app: LedgerInstance): ConsumerState {
		const found = app.flume
			.status()
			.subscriptions.find(({ name }) => name === SUBSCRIPTION);
		if (!found) throw new Error(`no subscription named ${SUBSCRIPTION}`);
		return found.state;
	}

	private unknownGaps(app: LedgerInstance): number {
		return app.flume
			.status()
			.gaps.filter(({ subscription }) => subscription === SUBSCRIPTION)
			.reduce((total, gap) => total + gap.unknown.count, 0);
	}

	private subscribeKept(app: LedgerInstance): LedgerDestination {
		const topic = this.controls.topics.kept;
		app.flume.topic(topic);
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic, name: BROADCAST },
			journal: new MemoryEffectJournal(),
			options: { delivery: DeliveryMode.Broadcast },
		});
	}

	private subscribe(app: LedgerInstance): LedgerDestination {
		const topic = this.controls.topics.deleted;
		app.flume.topic(topic);
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic, name: SUBSCRIPTION },
			journal: this.journal,
		});
	}
}
