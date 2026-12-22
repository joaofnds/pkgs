import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	JsonCodec,
	Random,
} from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import { BroadcastPositions } from "./broadcast-positions";
import { DeliveryLedger, LedgerInstance } from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { elapsed } from "./elapsed";
import { outcomeOf, tally } from "./emit-outcomes";
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import {
	everythingSettled,
	nothingPending,
	SettlementWait,
} from "./settled-deliveries";
import { StoredEvents } from "./stored-events";

export interface LongOutageControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long the broker stays unreachable, a whole number of sample periods. */
	readonly outageMs: number;
	/** How often the run reads the heap during the outage, a whole number of seconds. */
	readonly sampleEveryMs: number;
	/** How long each step around the outage may take: the slots filling, the broker reading disconnected and connected again, and every confirmed emit taking effect. */
	readonly settleWithinMs: number;
	readonly broker: BrokerFactory;
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	/** The bytes the heap holds after a forced collection. */
	heapAfterCollection(): number;
	/** Makes the broker unreachable. */
	cut(): void;
	/** Makes it reachable again. */
	restore(): void;
}

export interface LongOutageEvidence {
	/** How much the heap grew for each emit refused between the second sample and the last. The first sample is left out, since what the outage runs for the first time still grows the heap until then. */
	readonly keptPerRefusedEmitBytes: number;
	/** How the emits made during the outage settled, counted by outcome. */
	readonly outageOutcomes: Record<string, number>;
	/** Deliveries a handler still held when the outage ended. */
	readonly heldSlots: number;
}

const SLOTS = 4;
const SECOND_MS = 1_000;
const HELD = keysForEverySlot("held");
const WAITING = keysForEverySlot("waiting");

/** Holds every slot of a subscription while as many events wait at the broker, then keeps the broker unreachable while emitting a publish window each second and reading the heap after a collection each sample period. Once the broker returns it must confirm an emit, that event and every event confirmed before the outage must take effect, and the broker must still hold the broadcast position. */
export async function longOutageScenario(
	controls: LongOutageControls,
): Promise<LongOutageEvidence> {
	if (controls.sampleEveryMs % SECOND_MS !== 0)
		throw new RangeError("the sample period must be a whole number of seconds");
	if (controls.outageMs % controls.sampleEveryMs !== 0)
		throw new RangeError("the outage must be a whole number of sample periods");
	if (controls.outageMs < 3 * controls.sampleEveryMs)
		throw new RangeError(
			"the outage must last three sample periods, so its second and last samples differ",
		);

	return new LongOutageRun(controls).result();
}

class LongOutageRun {
	private readonly ledger: DeliveryLedger;
	private readonly app: LedgerInstance;
	private readonly broadcastJournal = new MemoryEffectJournal();
	private readonly released = Promise.withResolvers<void>();
	private held = 0;

	constructor(private readonly controls: LongOutageControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: controls.storedEvents,
		});
		this.app = this.ledger.instance({
			namespace: "long-outage",
			broker: controls.broker,
			codec: new JsonCodec(),
		});
	}

	result(): Promise<LongOutageEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[async () => this.released.resolve(), () => this.app.flume.stop()],
		);
	}

	private async run(): Promise<LongOutageEvidence> {
		const { topic } = this.controls;
		this.app.flume.topic(topic);
		const receipt = this.subscribeHeld();
		const cache = this.subscribeBroadcast();
		await this.app.flume.start();
		await this.holdEverySlot();
		await this.emitEach(WAITING);
		await this.settleBroadcast(cache);

		const evidence = await this.ledger.duringFault({}, () => this.outage());
		await this.emitEach(["after"]);
		this.released.resolve();

		await everythingSettled({
			ledger: this.ledger,
			...this.settlementOf([receipt, cache]),
		});
		await requireBroadcastPositionKept(
			this.controls.positions,
			this.app,
			cache,
		);

		return evidence;
	}

	private async holdEverySlot(): Promise<void> {
		await this.emitEach(HELD);
		await pollUntil(
			"a handler holds every slot",
			() => this.held === SLOTS,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
	}

	/** Settles every event at the broadcast subscription, since one the cut interrupts comes again only once its lease ends, long after the outage. */
	private async settleBroadcast(cache: LedgerDestination): Promise<void> {
		await pollUntil(
			"the broadcast subscription takes every event to its effect",
			() =>
				[...HELD, ...WAITING].every(
					(key) => this.broadcastJournal.records(key).length > 0,
				),
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await nothingPending(this.settlementOf([cache]));
	}

	/** Emits an event for each key, and rejects unless the broker confirms it. */
	private async emitEach(keys: readonly string[]): Promise<void> {
		for (const key of keys)
			await this.app.emit({ topic: this.controls.topic, key });
	}

	private settlementOf(
		destinations: readonly LedgerDestination[],
	): SettlementWait {
		return {
			pending: this.controls.pending,
			destinations,
			withinMs: this.controls.settleWithinMs,
			clock: this.controls.clock,
		};
	}

	/** Cuts the broker off for the outage, and resolves once the instance reads connected again. */
	private async outage(): Promise<LongOutageEvidence> {
		this.controls.cut();
		await pollUntil(
			"the instance reads disconnected",
			() => !this.app.flume.status().connected,
			this.controls.settleWithinMs,
			this.controls.clock,
		);

		const emitted = await this.emitWhileCut();
		const heldSlots = this.held;

		this.controls.restore();
		await pollUntil(
			"the instance reads connected",
			() => this.app.flume.status().connected,
			this.controls.settleWithinMs,
			this.controls.clock,
		);

		return { ...emitted, heldSlots };
	}

	private async emitWhileCut(): Promise<Omit<LongOutageEvidence, "heldSlots">> {
		const { outageMs, sampleEveryMs } = this.controls;
		const heapSamples: number[] = [];
		let outageOutcomes: Record<string, number> = {};
		const startMs = this.controls.clock.monotonicNow();

		for (let second = 1; second * SECOND_MS <= outageMs; second++) {
			outageOutcomes = tally(await this.emitWindow(second), outageOutcomes);
			const untilSecondEndsMs =
				startMs + second * SECOND_MS - this.controls.clock.monotonicNow();
			await elapsed(
				Math.max(0, Math.ceil(untilSecondEndsMs)),
				this.controls.clock,
			);
			if ((second * SECOND_MS) % sampleEveryMs === 0)
				heapSamples.push(this.controls.heapAfterCollection());
		}

		return {
			keptPerRefusedEmitBytes: this.growthPerEmit(heapSamples),
			outageOutcomes,
		};
	}

	private growthPerEmit([, second, ...later]: readonly number[]): number {
		const seconds = (later.length * this.controls.sampleEveryMs) / SECOND_MS;
		const last = later[later.length - 1];

		return (last - second) / (seconds * PUBLISH_WINDOW_MAX_COUNT);
	}

	/** Emits around the ledger, which keeps a record of every emit and would grow the heap the run samples. A stored emit still fails the run, since its delivery carries a key the ledger never recorded. */
	private emitWindow(second: number): Promise<string[]> {
		const { topic } = this.controls;

		return Promise.all(
			Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
				outcomeOf(
					this.app.flume.emit(topic, {
						ledgerTopic: topic,
						ledgerKey: `outage-${second}-${order}`,
					}),
				),
			),
		);
	}

	private subscribeHeld(): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app: this.app,
			subscription: { topic: this.controls.topic, name: "receipt" },
			journal: new MemoryEffectJournal(),
			options: {
				delivery: DeliveryMode.Competing,
				leaseMs: this.controls.leaseMs,
				slots: SLOTS,
			},
			beforeEffect: async () => {
				this.held += 1;
				await this.released.promise;
				this.held -= 1;
			},
		});
	}

	private subscribeBroadcast(): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app: this.app,
			subscription: { topic: this.controls.topic, name: "cache" },
			journal: this.broadcastJournal,
			options: {
				delivery: DeliveryMode.Broadcast,
				leaseMs: this.controls.leaseMs,
			},
		});
	}
}

function keysForEverySlot(name: string): readonly string[] {
	return Array.from({ length: SLOTS }, (_, slot) => `${name}-${slot}`);
}
