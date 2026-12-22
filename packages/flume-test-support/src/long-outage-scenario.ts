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
import { everythingSettled } from "./settled-deliveries";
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
	/** The heap after a collection at the end of each sample period of the outage, in order. */
	readonly heapSamples: readonly number[];
	/** How the emits made during the outage settled, counted by outcome. */
	readonly outageOutcomes: Record<string, number>;
	/** Emits made before the outage that the broker confirmed. */
	readonly confirmedBeforeOutage: number;
	/** Deliveries a handler still held when the outage ended. */
	readonly heldSlots: number;
}

const SLOTS = 4;
const SECOND_MS = 1_000;

/** Holds every slot of a subscription, then keeps the broker unreachable while emitting a publish window each second and reading the heap after a collection each sample period. Every emit confirmed before the outage must take effect once the broker returns, and the broker must still hold the broadcast position. */
export async function longOutageScenario(
	controls: LongOutageControls,
): Promise<LongOutageEvidence> {
	if (controls.sampleEveryMs % SECOND_MS !== 0)
		throw new RangeError("the sample period must be a whole number of seconds");
	if (controls.outageMs % controls.sampleEveryMs !== 0)
		throw new RangeError("the outage must be a whole number of sample periods");
	if (controls.outageMs < 2 * controls.sampleEveryMs)
		throw new RangeError(
			"the outage must last two sample periods, so its second and last samples differ",
		);

	return new LongOutageRun(controls).result();
}

interface Outage {
	readonly heapSamples: readonly number[];
	readonly outcomes: readonly string[];
	readonly heldSlots: number;
}

class LongOutageRun {
	private readonly ledger: DeliveryLedger;
	private readonly app: LedgerInstance;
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
		const { topic, settleWithinMs } = this.controls;
		this.app.flume.topic(topic);
		const receipt = this.subscribeHeld();
		const cache = this.subscribeBroadcast();
		await this.app.flume.start();
		for (let order = 0; order < SLOTS; order++)
			await this.app.emit({ topic, key: `before-${order}` });
		await pollUntil(
			"a handler holds every slot",
			() => this.held === SLOTS,
			settleWithinMs,
			this.controls.clock,
		);
		const { heapSamples, outcomes, heldSlots } = await this.ledger.duringFault(
			{},
			() => this.outage(),
		);
		this.released.resolve();
		await everythingSettled({
			ledger: this.ledger,
			pending: this.controls.pending,
			destinations: [receipt, cache],
			withinMs: settleWithinMs,
			clock: this.controls.clock,
		});
		await requireBroadcastPositionKept(
			this.controls.positions,
			this.app,
			cache,
		);

		return {
			heapSamples,
			outageOutcomes: tally(outcomes),
			confirmedBeforeOutage: this.confirmedBefore(),
			heldSlots,
		};
	}

	/** Cuts the broker off for the outage, and resolves once the instance reads connected again. */
	private async outage(): Promise<Outage> {
		this.controls.cut();
		await pollUntil(
			"the instance reads disconnected",
			() => !this.app.flume.status().connected,
			this.controls.settleWithinMs,
			this.controls.clock,
		);

		const sampled = await this.emitWhileCut();
		const heldSlots = this.held;

		this.controls.restore();
		await pollUntil(
			"the instance reads connected",
			() => this.app.flume.status().connected,
			this.controls.settleWithinMs,
			this.controls.clock,
		);

		return { ...sampled, heldSlots };
	}

	private async emitWhileCut(): Promise<Omit<Outage, "heldSlots">> {
		const { outageMs, sampleEveryMs } = this.controls;
		const heapSamples: number[] = [];
		const outcomes: string[] = [];
		const startMs = this.controls.clock.monotonicNow();

		for (let second = 1; second * SECOND_MS <= outageMs; second++) {
			outcomes.push(...(await this.emitWindow(second)));
			const untilSecondEndsMs =
				startMs + second * SECOND_MS - this.controls.clock.monotonicNow();
			await elapsed(
				Math.max(0, Math.ceil(untilSecondEndsMs)),
				this.controls.clock,
			);
			if ((second * SECOND_MS) % sampleEveryMs === 0)
				heapSamples.push(this.controls.heapAfterCollection());
		}

		return { heapSamples, outcomes };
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

	private confirmedBefore(): number {
		return Array.from(
			{ length: SLOTS },
			(_, order) => `before-${order}`,
		).filter(
			(key) =>
				this.ledger.outcome({ topic: this.controls.topic, key }) ===
				"confirmed",
		).length;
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
			journal: new MemoryEffectJournal(),
			options: {
				delivery: DeliveryMode.Broadcast,
				leaseMs: this.controls.leaseMs,
			},
		});
	}
}
