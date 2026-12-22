import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	JsonCodec,
	PermanentFailure,
	Random,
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
import { ledgerKeyIn } from "./ledger-key";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import {
	everythingSettled,
	nothingPending,
	SettlementWait,
} from "./settled-deliveries";
import { StoredEvents } from "./stored-events";

export type DeliveryEvidencePhase = "initial" | "restart";

export interface DeliveryEvidenceControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long an event may take to take effect or be parked. When the run interrupts a handler, it must exceed the lease, since the interrupted event comes again only once its lease ends. */
	readonly settleWithinMs: number;
	/** Whether the cut lands while a handler runs, before its event is acknowledged, rather than once every event is settled. */
	readonly interruptBeforeAck: boolean;
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	/** The broker each instance runs on: the first, and the one started again after the cut. */
	broker(phase: DeliveryEvidencePhase): BrokerFactory;
	/** Cuts the first instance off from the broker, as a process that dies does. */
	cut(): Promise<void>;
}

/** What the ledger saw for each event. */
export interface DeliveryEvidence {
	/** An event its handler takes effect for. */
	readonly normal: LedgerCounts;
	/** An event its handler refuses for good, so it is parked. */
	readonly parked: LedgerCounts;
	/** An event whose handler the cut interrupts, emitted only when `interruptBeforeAck` holds. */
	readonly interrupted: LedgerCounts;
}

const NORMAL = "normal";
const PARKED = "parked";
const INTERRUPTED = "interrupted";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const PARKED_LIMIT = 10;

/** Settles a normal and a poisoned event, cuts the broker, optionally while a third event's handler runs, and starts the instance again. Every event must take effect or be parked once, the interrupted one must come again and take effect once, and the restarted instance must keep its broadcast position. */
export async function deliveryEvidenceScenario(
	controls: DeliveryEvidenceControls,
): Promise<DeliveryEvidence> {
	if (
		controls.interruptBeforeAck &&
		controls.settleWithinMs <= controls.leaseMs
	)
		throw new RangeError(
			"the settle bound must exceed the lease, since the interrupted event comes again only once its lease ends",
		);

	return new DeliveryEvidenceRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
}

class DeliveryEvidenceRun {
	private readonly codec = new JsonCodec();
	private readonly journal = new MemoryEffectJournal();
	private readonly cut = Promise.withResolvers<void>();
	private readonly running: LedgerInstance[] = [];
	private readonly ledger: DeliveryLedger;
	private interruptedRunning = false;

	constructor(private readonly controls: DeliveryEvidenceControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<DeliveryEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => this.cut.resolve(),
				async () => {
					for (const app of this.running.splice(0)) await app.flume.stop();
				},
			],
		);
	}

	private async run(): Promise<DeliveryEvidence> {
		const initial = this.open("initial");
		await this.start(initial.app);
		await this.settleBeforeTheCut(initial);
		await this.ledger.duringFault({}, async () => {
			await this.controls.cut();
			this.cut.resolve();
			this.running.splice(this.running.indexOf(initial.app), 1);
			await initial.app.flume.stop();
		});

		const restart = this.open("restart");
		const cache = subscribeEffects({
			ledger: this.ledger,
			app: restart.app,
			subscription: { topic: this.controls.topic, name: BROADCAST },
			journal: new MemoryEffectJournal(),
			options: { delivery: DeliveryMode.Broadcast },
		});
		await this.start(restart.app);
		await this.observeParking(restart);
		await everythingSettled({
			ledger: this.ledger,
			...this.settlementOf(restart),
		});
		await this.observeParking(restart);
		await this.ledger.verify({ within: 0 });
		await requireBroadcastPositionKept(
			this.controls.positions,
			restart.app,
			cache,
		);

		return {
			normal: this.ledger.counts(restart.destination, NORMAL),
			parked: this.ledger.counts(restart.destination, PARKED),
			interrupted: this.ledger.counts(restart.destination, INTERRUPTED),
		};
	}

	private settlementOf({ destination }: Opened): SettlementWait {
		return {
			pending: this.controls.pending,
			destinations: [destination],
			withinMs: this.controls.settleWithinMs,
			clock: this.controls.clock,
		};
	}

	private async settleBeforeTheCut(initial: Opened): Promise<void> {
		const { app } = initial;
		const topic = this.controls.topic;
		await app.emit({ topic, key: NORMAL });
		await app.emit({ topic, key: PARKED });
		await pollUntil(
			"the normal event takes effect and the poisoned one is parked",
			async () =>
				this.journal.records(NORMAL).length > 0 &&
				(await this.parked(app)).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await nothingPending(this.settlementOf(initial));
		if (!this.controls.interruptBeforeAck) return;

		await app.emit({ topic, key: INTERRUPTED });
		await pollUntil(
			"the interrupted event's handler runs",
			() => this.interruptedRunning,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
	}

	private open(phase: DeliveryEvidencePhase): Opened {
		const app = this.ledger.instance({
			namespace: "delivery-evidence",
			broker: this.controls.broker(phase),
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic);
		const destination = subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal: this.journal,
			options: { leaseMs: this.controls.leaseMs },
			beforeEffect: (key) => this.beforeEffect(phase, key),
		});
		return { app, destination };
	}

	private async start(app: LedgerInstance): Promise<void> {
		await app.flume.start();
		this.running.push(app);
	}

	private async beforeEffect(
		phase: DeliveryEvidencePhase,
		key: string,
	): Promise<void> {
		if (key === PARKED)
			throw new PermanentFailure("the handler refuses this event");
		if (key === INTERRUPTED && phase === "initial") {
			this.interruptedRunning = true;
			await this.cut.promise;
			throw new Error("the cut ended the handler before it finished");
		}
	}

	private parked(app: LedgerInstance) {
		return app.flume.parked(this.controls.topic, SUBSCRIPTION, {
			limit: PARKED_LIMIT,
		});
	}

	private async observeParking({ app, destination }: Opened): Promise<void> {
		for (const parked of await this.parked(app)) {
			if (parked.kind !== "dead-letter")
				throw new Error("the broker parked a record it could not read", {
					cause: parked.error,
				});
			this.ledger.observe({
				destination,
				key: ledgerKeyIn(parked.body, this.codec),
				kind: "parking",
				recordId: parked.position,
			});
		}
	}
}
