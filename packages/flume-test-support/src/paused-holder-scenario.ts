import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	Hold,
	JsonCodec,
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
import { HeldHandler } from "./held-handler";
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { RecordedSettlements } from "./recorded-settlements";
import { runThenCleanUp } from "./run-then-clean-up";
import {
	everythingSettled,
	nothingPending,
	SettlementWait,
} from "./settled-deliveries";
import { StoredEvents } from "./stored-events";
import { tappedBroker } from "./tapped-broker";

export type PausedHolderRole = "paused" | "other";

export interface PausedHolderControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long each step may take. It must exceed the lease, since the other instance takes the event only once the paused one's lease ends. */
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	/** The broker each instance runs on: the one paused while it holds the event, and the one that takes it over. */
	broker(role: PausedHolderRole): BrokerFactory;
	/** Stops the paused instance's traffic with the broker both ways, as a process its host pauses sends and reads nothing. */
	pause(): Promise<void>;
	/** Lets the paused instance's traffic through again. */
	resume(): Promise<void>;
}

export interface PausedHolderEvidence {
	/** What the ledger saw for the event the paused instance held. */
	readonly held: LedgerCounts;
	/** What each extension the paused instance asked for found. */
	readonly extensions: readonly Hold[];
	/** How often the paused instance acknowledged the event. */
	readonly acknowledgements: number;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";

/** Pauses an instance past its lease while its handler holds an event, and resumes it once another instance took the event to its effect. The paused instance must find the delivery fenced and acknowledge it once its handler succeeds, the event must take effect once, and the other instance must keep its broadcast position. */
export async function pausedHolderScenario(
	controls: PausedHolderControls,
): Promise<PausedHolderEvidence> {
	if (controls.settleWithinMs <= controls.leaseMs)
		throw new RangeError(
			"the settle bound must exceed the lease, since the other instance takes the event only once the paused one's lease ends",
		);

	return new PausedHolderRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
}

class PausedHolderRun {
	private readonly codec = new JsonCodec();
	private readonly journal = new MemoryEffectJournal();
	private readonly handler = new HeldHandler();
	private readonly settlements = new RecordedSettlements();
	private readonly running: LedgerInstance[] = [];
	private readonly ledger: DeliveryLedger;
	private awaitingResume = false;

	constructor(private readonly controls: PausedHolderControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<PausedHolderEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => this.handler.release(),
				async () => {
					if (this.awaitingResume) await this.resume();
				},
				async () => {
					for (const app of this.running.splice(0)) await app.flume.stop();
				},
			],
		);
	}

	private async run(): Promise<PausedHolderEvidence> {
		const { topic, settleWithinMs } = this.controls;
		const holder = this.open("paused");
		await this.start(holder.app);
		await holder.app.emit({ topic, key: HELD });
		await pollUntil(
			"the paused instance's handler runs",
			() => this.handler.running > 0,
			settleWithinMs,
			this.controls.clock,
		);

		const { other, cache } = await this.ledger.duringFault({}, () =>
			this.takeOverWhilePaused(),
		);
		await pollUntil(
			"the paused instance finds the delivery fenced",
			() => this.settlements.extensions.includes("fenced"),
			settleWithinMs,
			this.controls.clock,
		);
		this.handler.release();
		await pollUntil(
			"the paused instance acknowledges the event",
			() => this.settlements.acknowledgements > 0,
			settleWithinMs,
			this.controls.clock,
		);
		await everythingSettled({
			ledger: this.ledger,
			...this.settlementOf(other),
		});
		await requireBroadcastPositionKept(
			this.controls.positions,
			other.app,
			cache,
		);

		return {
			held: this.ledger.counts(other.destination, HELD),
			extensions: this.settlements.extensions,
			acknowledgements: this.settlements.acknowledgements,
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

	/** Pauses the holder until the other instance has settled the event the holder's handler still holds. */
	private async takeOverWhilePaused(): Promise<{
		readonly other: Opened;
		readonly cache: LedgerDestination;
	}> {
		await this.controls.pause();
		this.awaitingResume = true;
		const other = this.open("other");
		const cache = this.subscribeBroadcast(other.app);
		await this.start(other.app);
		await pollUntil(
			"the other instance takes the event to its effect",
			() => this.journal.records(HELD).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await nothingPending(this.settlementOf(other));
		await this.resume();

		return { other, cache };
	}

	private async resume(): Promise<void> {
		await this.controls.resume();
		this.awaitingResume = false;
	}

	private open(role: PausedHolderRole): Opened {
		const broker = this.controls.broker(role);
		const app = this.ledger.instance({
			namespace: "paused-holder",
			broker:
				role === "paused"
					? (instance) =>
							tappedBroker(broker(instance), {
								delivered: (_sub, message) => this.settlements.record(message),
							})
					: broker,
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic);
		const destination = subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal: this.journal,
			options: { leaseMs: this.controls.leaseMs },
			beforeEffect: async () => {
				if (role === "paused") await this.handler.handle();
			},
		});
		return { app, destination };
	}

	private subscribeBroadcast(app: LedgerInstance): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: BROADCAST },
			journal: new MemoryEffectJournal(),
			options: { delivery: DeliveryMode.Broadcast },
		});
	}

	private async start(app: LedgerInstance): Promise<void> {
		await app.flume.start();
		this.running.push(app);
	}
}
