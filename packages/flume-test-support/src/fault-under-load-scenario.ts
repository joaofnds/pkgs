import {
	BrokerFactory,
	Clock,
	DeliveredMessage,
	DeliveryMode,
	JsonCodec,
	Random,
} from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import { ConnectedWatch } from "./connected-watch";
import { DeliveryLedger, LedgerInstance } from "./delivery-ledger";
import { EffectJournal, MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { elapsed } from "./elapsed";
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { overridingSettlements } from "./overriding-settlements";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { ReportedGapError } from "./reported-gap-error";
import { REQUESTS_CAUGHT, RequestsInFlight } from "./requests-in-flight";
import { runThenCleanUp } from "./run-then-clean-up";
import { everythingSettled } from "./settled-deliveries";
import { SteadyProducer } from "./steady-producer";
import { StoredEvents } from "./stored-events";
import { tappedBroker } from "./tapped-broker";
import { UnansweredRequests } from "./unanswered-requests";

export interface FaultUnderLoadControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long a confirmed emit may take to reach its effect. It must exceed the lease, since a delivery in flight at the fault comes again only once its lease ends. */
	readonly deliverWithinMs: number;
	/** How long the broker may take to confirm an emit before the fault, to confirm one again after it, and the instance to report itself connected again. */
	readonly confirmAgainWithinMs: number;
	readonly broker: BrokerFactory;
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	/** Where the handler writes its effects. An in-memory journal by default. */
	readonly journal?: EffectJournal;
	/** Breaks the broker's connections, or the broker itself, and resolves once the broker serves again. The fault starts while several handlers run and an emit starts every few milliseconds, so one that first stops the broker's answers and waits with `untilInFlight` catches emits and acknowledgements unanswered. */
	fault(requests: RequestsInFlight): Promise<void>;
}

export interface FaultUnderLoadEvidence {
	/** Emits started before the fault that the broker confirmed. */
	readonly confirmedBeforeFault: number;
	/** Emits started once the fault began that the broker confirmed. */
	readonly confirmedAfterFault: number;
	/** Effect records the competing subscription's handler wrote, for every emit that reached it. */
	readonly effects: number;
	/** Each value `status()` reported for `connected`, in the order it changed. */
	readonly connectedStates: readonly boolean[];
}

/** How long each handler runs: long enough that several run at any moment of the load, and short enough that a subscription keeps up with it. */
const HANDLER_MS = 50;

/** Emits steadily through a broker whose connections fail, then recover. A competing and a broadcast subscription take every emit, neither may report a gap, and the broker must still hold the broadcast position. Every emit must settle, the broker must confirm emits again and the instance report itself connected within `confirmAgainWithinMs`, and every confirmed emit must take effect once within `deliverWithinMs`. */
export async function faultUnderLoadScenario(
	controls: FaultUnderLoadControls,
): Promise<FaultUnderLoadEvidence> {
	if (controls.deliverWithinMs <= controls.leaseMs)
		throw new RangeError(
			"the delivery bound must exceed the lease, since a delivery in flight at the fault comes again only once its lease ends",
		);

	return new FaultUnderLoadRun(controls).result();
}

interface Destinations {
	readonly receipt: LedgerDestination;
	readonly cache: LedgerDestination;
}

class FaultUnderLoadRun {
	private readonly ledger: DeliveryLedger;
	private readonly app: LedgerInstance;
	private readonly journal: EffectJournal;
	private readonly requests = new UnansweredRequests();
	private handling = 0;
	private settled = 0;
	/** Settles once the fault resolves. Until then the broker may serve no reads, so the ledger reads it apart from flume only afterwards. */
	private faultOver: Promise<void> = Promise.resolve();

	constructor(private readonly controls: FaultUnderLoadControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: {
				has: async (query) => {
					await this.faultOver;
					return controls.storedEvents.has(query);
				},
			},
		});
		this.app = this.ledger.instance({
			namespace: "fault-under-load",
			broker: (instance) =>
				tappedBroker(controls.broker(instance), {
					delivered: (_sub, message) => this.counted(message),
					publish: (send) => this.requests.emit(send),
				}),
			codec: new JsonCodec(),
		});
		this.journal = controls.journal ?? new MemoryEffectJournal();
	}

	async result(): Promise<FaultUnderLoadEvidence> {
		this.app.flume.topic(this.controls.topic);
		const receipt = this.subscribe({
			name: "receipt",
			delivery: DeliveryMode.Competing,
			journal: this.journal,
		});
		const cache = this.subscribe({
			name: "cache",
			delivery: DeliveryMode.Broadcast,
			journal: new MemoryEffectJournal(),
		});
		await this.app.flume.start();
		const watch = new ConnectedWatch(
			() => this.app.flume.status().connected,
			this.controls.clock,
		);
		const producer = new SteadyProducer(
			this.app,
			this.controls.topic,
			this.controls.clock,
		);

		return runThenCleanUp(
			() => this.run(watch, producer, { receipt, cache }),
			[
				async () => {
					watch.stop();
				},
				async () => {
					const failures = await producer.stop();
					if (failures.length > 0)
						throw new AggregateError(
							failures,
							"emits failed for a reason other than the publish",
						);
				},
				() => this.app.flume.stop(),
			],
		);
	}

	private subscribe({
		name,
		delivery,
		journal,
	}: {
		name: string;
		delivery: DeliveryMode;
		journal: EffectJournal;
	}): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app: this.app,
			subscription: { topic: this.controls.topic, name },
			journal,
			options: { delivery, leaseMs: this.controls.leaseMs },
			beforeEffect: () => this.handle(),
		});
	}

	/** `message`, counted here while its acknowledgement waits on an answer and once it is settled. */
	private counted(message: DeliveredMessage): DeliveredMessage {
		return overridingSettlements(message, {
			ack: async () => {
				await this.requests.acknowledge(() => message.ack());
				this.settled += 1;
			},
		});
	}

	private async handle(): Promise<void> {
		this.handling += 1;
		try {
			await elapsed(HANDLER_MS, this.controls.clock);
		} finally {
			this.handling -= 1;
		}
	}

	private async run(
		watch: ConnectedWatch,
		producer: SteadyProducer,
		{ receipt, cache }: Destinations,
	): Promise<FaultUnderLoadEvidence> {
		await this.emitConfirmed("an emit is confirmed before the fault", producer);
		await pollUntil(
			"an event is settled and several handlers run before the fault",
			() => this.settled > 0 && this.handling >= REQUESTS_CAUGHT,
			this.controls.confirmAgainWithinMs,
			this.controls.clock,
		);
		const faultStart = producer.keys.length;
		await this.ledger.duringFault({}, () => this.recover(producer));
		await this.emitConfirmed(
			"an emit started after the recovery is confirmed",
			producer,
		);
		await producer.stop();
		await everythingSettled({
			ledger: this.ledger,
			pending: this.controls.pending,
			destinations: [receipt, cache],
			withinMs: this.controls.deliverWithinMs,
			clock: this.controls.clock,
		});
		const gapped = this.gappedSubscriptions();
		if (gapped.length > 0) throw new ReportedGapError(gapped);
		await requireBroadcastPositionKept(
			this.controls.positions,
			this.app,
			cache,
		);

		return {
			confirmedBeforeFault: this.confirmed(producer.keys.slice(0, faultStart)),
			confirmedAfterFault: this.confirmed(producer.keys.slice(faultStart)),
			effects: producer.keys.reduce(
				(effects, key) => effects + this.journal.records(key).length,
				0,
			),
			connectedStates: watch.stop(),
		};
	}

	/** Breaks the broker, and resolves once it serves again, confirms an emit started since, and the instance reports itself connected. */
	private async recover(producer: SteadyProducer): Promise<void> {
		this.faultOver = this.controls.fault(this.requests);
		await this.faultOver;
		await this.emitConfirmed("an emit is confirmed after the fault", producer);
		await pollUntil(
			"the instance reports itself connected after the fault",
			() => this.app.flume.status().connected,
			this.controls.confirmAgainWithinMs,
			this.controls.clock,
		);
	}

	/** Resolves once the broker confirms an emit the producer starts from now on. */
	private emitConfirmed(
		condition: string,
		producer: SteadyProducer,
	): Promise<void> {
		const from = producer.keys.length;

		return pollUntil(
			condition,
			() => this.confirmed(producer.keys.slice(from)) > 0,
			this.controls.confirmAgainWithinMs,
			this.controls.clock,
		);
	}

	private gappedSubscriptions(): readonly string[] {
		return this.app.flume
			.status()
			.gaps.filter(
				(gap) =>
					gap.neverDelivered.count +
						gap.removedWhilePending.count +
						gap.unknown.count +
						gap.parkedExpired.count +
						gap.parkedUnknown.count >
					0,
			)
			.map(({ subscription }) => subscription);
	}

	private confirmed(keys: readonly string[]): number {
		return keys.filter(
			(key) =>
				this.ledger.outcome({ topic: this.controls.topic, key }) ===
				"confirmed",
		).length;
	}
}
