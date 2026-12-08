import {
	BrokerFactory,
	broadcastThresholdMs,
	DeliveredMessage,
	DeliveryMode,
	Hold,
	JsonCodec,
	Retention,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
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
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { ledgerKeyOf } from "./ledger-key";
import { LostConfirmedEmitsError } from "./lost-confirmed-emits-error";
import { pollUntil } from "./poll-until";
import { RecordedSettlements } from "./recorded-settlements";
import { runThenCleanUp } from "./run-then-clean-up";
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
	readonly topic: string;
	readonly leaseMs: number;
	/** How long each step may take. It must exceed the lease, since the claimant takes the held event only once the holder's lease ends. */
	readonly settleWithinMs: number;
	/** How long the run goes on once the failover is over, before it checks every emit. */
	readonly runOnForMs: number;
	/** Reads the new primary, which the run does only once the failover is over. */
	readonly storedEvents: StoredEvents;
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
	/** What the broker answered to each of the holder's extensions once it resumed. */
	readonly extensionsAfterFailover: readonly Hold[];
	/** How many of the holder's acknowledgements of the held event the broker took. */
	readonly holderAcknowledgements: number;
	/** How many times the holder handed the held event back. */
	readonly holderHandBacks: number;
	/** Keys delivered again although the replica held their delivery settled when it stopped replicating. */
	readonly repeatedAfterSettling: readonly string[];
	/** Emits started once the failover was over that the broker stored. */
	readonly storedAfterFailover: number;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const NAMESPACE = "failover";
const QUIET_MS = 1_000;
/** A topic this young is swept every 6 s, so the claimant observes its broadcast position several times while the run goes on after the failover. */
const TOPIC_AGE_MS = 60_000;
/** How often the claimant's sweep observes broadcast positions on a topic of `TOPIC_AGE_MS`. */
const OBSERVATION_PERIOD_MS = 6_000;

/** How long a run on `leaseMs` goes on once the failover is over for the claimant to observe its broadcast position past the dead-position threshold, and for two observation periods after it. */
export function failoverRunOnMs(leaseMs: number): number {
	return broadcastThresholdMs(leaseMs) + 2 * OBSERVATION_PERIOD_MS;
}

/** Stops the replica replicating while the holder's handler holds an event, lets the claimant take the event over on the old primary while the holder is stalled past its lease, then fails over to the replica, which still holds the event at the holder's count. The holder stays stalled until the new primary delivers the event again, which must happen within a lease of the failover. The run fails unless the replica still holds the event at the holder's count once the claimant has taken it over, and reports what the extensions the new primary answered once the holder resumed found, and each delivery repeated that the replica held settled. Every emit must settle, every stored one take effect, and the claimant keep its broadcast position. */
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
	private readonly clock = new SystemClock();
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
	private holderStalled = false;

	constructor(private readonly controls: FailoverControls) {
		this.ledger = new DeliveryLedger({
			clock: this.clock,
			random: new SystemRandom(),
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
			[receipt, await this.controls.settledOnReplica(receipt)],
			[cache, await this.controls.settledOnReplica(cache)],
		]);

		await this.controls.stallHolder();
		this.holderStalled = true;
		await pollUntil(
			"the claimant takes the held event to its effect",
			() => this.journal.records(HELD).length > 0,
			this.controls.settleWithinMs,
		);
		await this.requireReplicaHoldsHeld(receipt);

		const deliveredBeforeFailover = this.ledger.counts(
			receipt,
			HELD,
		).deliveries;

		await this.controls.failover();
		this.failedOver.resolve();
		const failoverEnd = producer.keys.length;

		await pollUntil(
			"the new primary delivers the held event again",
			() =>
				this.ledger.counts(receipt, HELD).deliveries > deliveredBeforeFailover,
			this.controls.leaseMs,
		);
		const answeredBefore = await this.resumeHolder();

		await this.requireConfirmedStored(producer.keys.slice(0, failoverEnd));

		await elapsed(this.controls.runOnForMs, this.clock);
		await producer.stop();
		await this.ledger.verify({
			within: this.controls.settleWithinMs,
			quietFor: QUIET_MS,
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
			repeatedAfterSettling: this.repeated(settled),
			storedAfterFailover: this.stored(producer.keys.slice(failoverEnd)),
		};
	}

	private async holdEvent(holder: LedgerInstance): Promise<void> {
		await holder.emit(
			{ topic: this.controls.topic, key: HELD },
			{ allowRedelivery: true },
		);
		await pollUntil(
			"the holder's handler runs",
			() => this.handler.running > 0,
			this.controls.settleWithinMs,
		);
	}

	private async loadFrom(claimant: LedgerInstance): Promise<SteadyProducer> {
		const producer = new SteadyProducer(
			claimant,
			this.controls.topic,
			this.clock,
		);
		this.producer = producer;
		await pollUntil(
			"an emit is confirmed before the replica stops replicating",
			() => this.stored(producer.keys) > 0,
			this.controls.settleWithinMs,
		);
		return producer;
	}

	/** Resumes the holder, waits for the broker to answer one of its extensions, then lets its handler finish and waits for its acknowledgement. Returns how many of its extensions the broker had answered before it resumed. */
	private async resumeHolder(): Promise<number> {
		const answeredBefore = this.settlements.extensionsAnswered;
		await this.controls.resumeHolder();
		this.holderStalled = false;
		await pollUntil(
			"the broker answers an extension of the resumed holder",
			() => this.settlements.extensionsAnsweredAfter(answeredBefore).length > 0,
			this.controls.settleWithinMs,
		);
		this.handler.release();
		await pollUntil(
			"the holder acknowledges the held event",
			() => this.settlements.acknowledgements > 0,
			this.controls.settleWithinMs,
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

	private repeated(
		settled: ReadonlyMap<LedgerDestination, readonly string[]>,
	): string[] {
		const repeated = new Set<string>();
		for (const [destination, ids] of settled)
			for (const id of ids) {
				const key = this.keysById.get(id);
				if (key === undefined) continue;

				if (this.ledger.counts(destination, key).deliveries > 1)
					repeated.add(key);
			}
		return [...repeated];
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
		const key = ledgerKeyOf(
			this.codec.decode(Envelope.parse(message.body).payload),
		);
		this.keysById.set(message.id, key);
		if (role !== "holder" || key !== HELD) return message;

		this.heldMessage ??= message;
		return this.settlements.record(message);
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
			options: {
				leaseMs: this.controls.leaseMs,
				slots: role === "holder" ? 1 : undefined,
			},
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
