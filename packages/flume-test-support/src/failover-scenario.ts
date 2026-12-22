import {
	BrokerFactory,
	broadcastThresholdMs,
	Clock,
	DeliveredMessage,
	DeliveryMode,
	extensionIntervalMs,
	Hold,
	JsonCodec,
	PositionObservation,
	Random,
	Retention,
} from "@joaofnds/flume";
import { sweepPeriodMs } from "@joaofnds/flume/testing";
import { BroadcastPositions } from "./broadcast-positions";
import {
	DeliveryLedger,
	LedgerCounts,
	LedgerInstance,
} from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { elapsed } from "./elapsed";
import { HeldHandler } from "./held-handler";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "./kept-broadcast-position";
import { destinationId, LedgerDestination } from "./ledger-destination";
import { ledgerKeyIn } from "./ledger-key";
import { LostConfirmedEmitsError } from "./lost-confirmed-emits-error";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { PositionWatch } from "./position-watch";
import { RecordedSettlements } from "./recorded-settlements";
import { runThenCleanUp } from "./run-then-clean-up";
import { everythingSettled } from "./settled-deliveries";
import { SteadyProducer } from "./steady-producer";
import { StoredEvents } from "./stored-events";
import { tappedBroker } from "./tapped-broker";
import { UnreplicatedDeliveryError } from "./unreplicated-delivery-error";

export type FailoverRole = "holder" | "claimant";

/** One delivery a subscription holds pending. */
export interface PendingDelivery {
	readonly destination: LedgerDestination;
	readonly messageId: string;
}

export interface FailoverControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long each step may take. It must exceed the lease, since the claimant takes the held event only once the holder's lease ends. */
	readonly settleWithinMs: number;
	/** Reads the new primary, which the run does only once the failover is over. */
	readonly storedEvents: StoredEvents;
	/** Reads the new primary, which the run does only once the failover is over. */
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	/** The broker each instance reaches through its own endpoint: the holder, stalled while its handler holds an event, and the claimant, which takes the event over and emits the load. */
	broker(role: FailoverRole): BrokerFactory;
	/** Stops the replica replicating, so it keeps what it held at that moment. */
	stopReplication(): Promise<void>;
	/** The delivery count the replica holds for a pending delivery, and 0 when it holds it settled or not at all. */
	deliveryCountOnReplica(delivery: PendingDelivery): Promise<number>;
	/** The id of each message the replica holds as delivered to the destination and settled. */
	settledOnReplica(destination: LedgerDestination): Promise<readonly string[]>;
	/** Stops the holder's traffic both ways, as a process its host pauses sends and reads nothing. */
	stallHolder(): Promise<void>;
	/** Lets the holder's traffic through its endpoint again. */
	resumeHolder(): Promise<void>;
	/** Promotes the replica in place of a primary that stopped answering, and resolves once every endpoint forwards to it. */
	failover(): Promise<void>;
}

export interface FailoverEvidence {
	/** What the ledger saw for the event the holder held. */
	readonly held: LedgerCounts;
	/** What the broker answered to each of the holder's extensions once it resumed, while its handler ran for two extension intervals past the first answer. */
	readonly extensionsAfterFailover: readonly Hold[];
	/** How many of the holder's acknowledgements of the held event the broker took. */
	readonly holderAcknowledgements: number;
	/** How many times the holder handed the held event back. */
	readonly holderHandBacks: number;
	/** Emits started once the failover was over that the broker stored. */
	readonly storedAfterFailover: number;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const NAMESPACE = "failover";
const TOPIC_AGE_MS = 60_000;

/** Stops the replica replicating while the holder's handler holds an event, lets the claimant take the event over on the old primary while the holder is stalled past its lease, then fails over to the replica, which still holds the event at the holder's count. The holder stays stalled until the new primary delivers the event again, which must happen within a lease of the failover. The run fails unless the replica still holds the event at the holder's count once the claimant has taken it over, or when an event the replica held settled, or one settled on the new primary, is delivered again. It reports what the extensions the new primary answered once the holder resumed found. The run then goes on until the holder has observed the claimant's broadcast position on the new primary twice, the dead-position threshold apart, and begun another observation, by when a holder that judged it dead has deleted it. It fails when the holder does not get that far. Every emit must settle, every stored one take effect, and the claimant keep that position. */
export async function failoverScenario(
	controls: FailoverControls,
): Promise<FailoverEvidence> {
	if (controls.settleWithinMs <= controls.leaseMs)
		throw new RangeError(
			"the settle bound must exceed the lease, since the claimant takes the held event only once the holder's lease ends",
		);

	return new FailoverRun(controls).result();
}

class FailoverRun {
	private readonly codec = new JsonCodec();
	private readonly journal = new MemoryEffectJournal();
	private readonly handler = new HeldHandler();
	private readonly settlements = new RecordedSettlements();
	private readonly ledger: DeliveryLedger;
	private readonly keysById = new Map<string, string>();
	private readonly failedOver = Promise.withResolvers<void>();
	private readonly running: LedgerInstance[] = [];
	private heldMessage?: DeliveredMessage;
	private producer?: SteadyProducer;
	private positionWatch?: PositionWatch;
	private holderStalled = false;

	constructor(private readonly controls: FailoverControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: {
				has: async (query) => {
					await this.failedOver.promise;
					return controls.storedEvents.has(query);
				},
			},
		});
	}

	result(): Promise<FailoverEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => this.handler.release(),
				async () => this.failedOver.resolve(),
				async () => {
					if (this.holderStalled) await this.controls.resumeHolder();
				},
				async () => {
					const failures = (await this.producer?.stop()) ?? [];
					if (failures.length > 0)
						throw new AggregateError(
							failures,
							"emits failed for a reason other than the publish",
						);
				},
				async () => {
					for (const app of this.running.splice(0)) await app.flume.stop();
				},
			],
		);
	}

	private async run(): Promise<FailoverEvidence> {
		const holder = this.open("holder");
		const receipt = this.subscribeReceipt(holder, "holder");
		await this.start(holder);
		await this.holdEvent(holder);

		const claimant = this.open("claimant");
		this.subscribeReceipt(claimant, "claimant");
		const cache = this.subscribeBroadcast(claimant);
		await this.start(claimant);
		const producer = await this.loadFrom(claimant);

		await this.controls.stopReplication();
		const settled = new Map([
			[destinationId(receipt), await this.keysSettledOnReplica(receipt)],
			[destinationId(cache), await this.keysSettledOnReplica(cache)],
		]);
		const deliveredBeforeFailover = await this.ledger.duringFault(
			{
				losesUnconfirmed: true,
				holdsSettled: (destination, key) =>
					settled.get(destinationId(destination))?.has(key) ?? false,
			},
			() => this.failOverPastLease(receipt),
		);
		this.failedOver.resolve();
		const failoverEnd = producer.keys.length;
		const watch = new PositionWatch({
			position: positionOf(claimant, cache),
			thresholdMs: broadcastThresholdMs(this.controls.leaseMs),
			clock: this.controls.clock,
		});
		this.positionWatch = watch;

		await pollUntil(
			"the new primary delivers the held event again",
			() =>
				this.ledger.counts(receipt, HELD).deliveries > deliveredBeforeFailover,
			this.controls.leaseMs,
			this.controls.clock,
		);
		const answeredBefore = await this.resumeHolder();

		await this.requireConfirmedStored(producer.keys.slice(0, failoverEnd));

		await pollUntil(
			"the holder has had what it takes to delete the claimant's broadcast position",
			() => watch.judged,
			broadcastThresholdMs(this.controls.leaseMs) +
				3 * sweepPeriodMs(TOPIC_AGE_MS) +
				this.controls.settleWithinMs,
			this.controls.clock,
		);
		await producer.stop();
		await everythingSettled({
			ledger: this.ledger,
			pending: this.controls.pending,
			destinations: [receipt, cache],
			withinMs: this.controls.settleWithinMs,
			clock: this.controls.clock,
		});
		await requireBroadcastPositionKept(
			this.controls.positions,
			claimant,
			cache,
		);

		return {
			held: this.ledger.counts(receipt, HELD),
			extensionsAfterFailover:
				this.settlements.extensionsAnsweredAfter(answeredBefore),
			holderAcknowledgements: this.settlements.acknowledgements,
			holderHandBacks: this.settlements.handBacks,
			storedAfterFailover: this.stored(producer.keys.slice(failoverEnd)),
		};
	}

	private async holdEvent(holder: LedgerInstance): Promise<void> {
		await holder.emit({ topic: this.controls.topic, key: HELD });
		await pollUntil(
			"the holder's handler runs",
			() => this.handler.running > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
	}

	private async loadFrom(claimant: LedgerInstance): Promise<SteadyProducer> {
		const producer = new SteadyProducer(
			claimant,
			this.controls.topic,
			this.controls.clock,
		);
		this.producer = producer;
		await pollUntil(
			"an emit is confirmed before the replica stops replicating",
			() => this.stored(producer.keys) > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		return producer;
	}

	/** Stalls the holder until the claimant has taken the held event over, then fails over. Returns how often the event had been delivered by then. */
	private async failOverPastLease(receipt: LedgerDestination): Promise<number> {
		await this.controls.stallHolder();
		this.holderStalled = true;
		await pollUntil(
			"the claimant takes the held event to its effect",
			() => this.journal.records(HELD).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await this.requireReplicaHoldsHeld(receipt);
		const { deliveries } = this.ledger.counts(receipt, HELD);
		await this.controls.failover();

		return deliveries;
	}

	private async keysSettledOnReplica(
		destination: LedgerDestination,
	): Promise<ReadonlySet<string | undefined>> {
		const ids = await this.controls.settledOnReplica(destination);
		return new Set(ids.map((id) => this.keysById.get(id)));
	}

	/** Resumes the holder, waits for the broker to answer one of its extensions and for two more to come due, then lets its handler finish and waits for its acknowledgement. Returns how many of its extensions the broker had answered before it resumed. */
	private async resumeHolder(): Promise<number> {
		const answeredBefore = this.settlements.extensionsAnswered;
		await this.controls.resumeHolder();
		this.holderStalled = false;
		await pollUntil(
			"the broker answers an extension of the resumed holder",
			() => this.settlements.extensionsAnsweredAfter(answeredBefore).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await elapsed(
			2 * extensionIntervalMs(this.controls.leaseMs),
			this.controls.clock,
		);
		this.handler.release();
		await pollUntil(
			"the holder acknowledges the held event",
			() => this.settlements.acknowledgements > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		return answeredBefore;
	}

	private async requireReplicaHoldsHeld(
		receipt: LedgerDestination,
	): Promise<void> {
		const held = this.requireHeldMessage();

		const onReplica = await this.controls.deliveryCountOnReplica({
			destination: receipt,
			messageId: held.id,
		});
		if (onReplica !== held.deliveryCount)
			throw new UnreplicatedDeliveryError(
				held.id,
				held.deliveryCount,
				onReplica,
			);
	}

	/** Fails the run unless the new primary stores every one of `keys` the broker confirmed. */
	private async requireConfirmedStored(keys: readonly string[]): Promise<void> {
		const confirmed = this.ledger.confirmedEvents(
			keys.map((key) => ({ topic: this.controls.topic, key })),
		);

		const lost: string[] = [];
		for (const [key, event] of confirmed)
			if (!(await this.controls.storedEvents.has(event))) lost.push(key);
		if (lost.length > 0) throw new LostConfirmedEmitsError(lost);
	}

	private requireHeldMessage(): DeliveredMessage {
		if (this.heldMessage === undefined)
			throw new Error("the holder recorded no delivery of the held event");

		return this.heldMessage;
	}

	private stored(keys: readonly string[]): number {
		return keys.filter((key) => {
			const outcome = this.ledger.outcome({ topic: this.controls.topic, key });
			return outcome === "confirmed" || outcome === "found";
		}).length;
	}

	private open(role: FailoverRole): LedgerInstance {
		const broker = this.controls.broker(role);
		const app = this.ledger.instance({
			namespace: NAMESPACE,
			broker: (instance) =>
				tappedBroker(broker(instance), {
					delivered: (_sub, message) => this.delivered(role, message),
					observe: (read) => this.observed(role, read),
				}),
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic, {
			retention: Retention.window({ maxAgeMs: TOPIC_AGE_MS }),
		});
		return app;
	}

	private delivered(
		role: FailoverRole,
		message: DeliveredMessage,
	): DeliveredMessage {
		const key = ledgerKeyIn(message.body, this.codec);
		this.keysById.set(message.id, key);
		if (role !== "holder" || key !== HELD) return message;

		this.heldMessage ??= message;
		return this.settlements.record(message);
	}

	private observed(
		role: FailoverRole,
		read: () => Promise<PositionObservation>,
	): Promise<PositionObservation> {
		if (role !== "holder" || this.positionWatch === undefined) return read();

		return this.positionWatch.observe(read);
	}

	private subscribeReceipt(
		app: LedgerInstance,
		role: FailoverRole,
	): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal: this.journal,
			options: { leaseMs: this.controls.leaseMs },
			beforeEffect: async (key) => {
				if (role === "holder" && key === HELD) await this.handler.handle();
			},
		});
	}

	private subscribeBroadcast(app: LedgerInstance): LedgerDestination {
		return subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: BROADCAST },
			journal: new MemoryEffectJournal(),
			options: {
				delivery: DeliveryMode.Broadcast,
				leaseMs: this.controls.leaseMs,
			},
		});
	}

	private async start(app: LedgerInstance): Promise<void> {
		await app.flume.start();
		this.running.push(app);
	}
}
