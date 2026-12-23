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
import { DeliveryLedger } from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { elapsed } from "./elapsed";
import { HeldHandler } from "./held-handler";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "./kept-broadcast-position";
import { destinationId, LedgerDestination } from "./ledger-destination";
import { LedgerCounts } from "./ledger-evidence";
import { LedgerInstance } from "./ledger-instance";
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
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	readonly positions: BroadcastPositions;
	broker(role: FailoverRole): BrokerFactory;
	stopReplication(): Promise<void>;
	deliveryCountOnReplica(delivery: PendingDelivery): Promise<number>;
	settledOnReplica(destination: LedgerDestination): Promise<readonly string[]>;
	stallHolder(): Promise<void>;
	resumeHolder(): Promise<void>;
	failover(): Promise<void>;
}

export interface FailoverEvidence {
	readonly held: LedgerCounts;
	readonly extensionsAfterFailover: readonly Hold[];
	readonly holderAcknowledgements: number;
	readonly holderHandBacks: number;
	readonly storedAfterFailover: number;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const NAMESPACE = "failover";
const TOPIC_AGE_MS = 60_000;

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
				async () => this.producer?.finish(),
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
		const deliveredBefore = await this.loseUnreplicated(receipt, cache);

		this.failedOver.resolve();
		const emittedBefore = producer.keys.length;
		const watch = this.watchPosition(claimant, cache);

		await this.untilDeliveredAgain(receipt, deliveredBefore);
		const answeredBefore = await this.resumeHolder();

		await this.requireConfirmedStored(producer.keys.slice(0, emittedBefore));
		await this.untilJudged(watch);
		await producer.stop();
		await this.settle(claimant, { receipt, cache });

		return {
			held: this.ledger.counts(receipt, HELD),
			extensionsAfterFailover:
				this.settlements.extensionsAnsweredAfter(answeredBefore),
			holderAcknowledgements: this.settlements.acknowledgements,
			holderHandBacks: this.settlements.handBacks,
			storedAfterFailover: this.stored(producer.keys.slice(emittedBefore)),
		};
	}

	/** Fails over to a replica that stopped replicating, so it holds settled only what had reached it by then, and returns how often the held event was delivered before. */
	private async loseUnreplicated(
		receipt: LedgerDestination,
		cache: LedgerDestination,
	): Promise<number> {
		const settled = new Map([
			[destinationId(receipt), await this.keysSettledOnReplica(receipt)],
			[destinationId(cache), await this.keysSettledOnReplica(cache)],
		]);

		return this.ledger.duringFault(
			{
				losesUnconfirmed: true,
				holdsSettled: (destination, key) =>
					settled.get(destinationId(destination))?.has(key) ?? false,
			},
			() => this.failOverPastLease(receipt),
		);
	}

	private watchPosition(
		app: LedgerInstance,
		destination: LedgerDestination,
	): PositionWatch {
		const watch = new PositionWatch({
			position: positionOf(app, destination),
			thresholdMs: broadcastThresholdMs(this.controls.leaseMs),
			clock: this.controls.clock,
		});

		this.positionWatch = watch;

		return watch;
	}

	private untilDeliveredAgain(
		receipt: LedgerDestination,
		deliveredBefore: number,
	): Promise<void> {
		return pollUntil(
			"the new primary delivers the held event again",
			() => this.ledger.counts(receipt, HELD).deliveries > deliveredBefore,
			this.controls.leaseMs,
			this.controls.clock,
		);
	}

	private untilJudged(watch: PositionWatch): Promise<void> {
		return pollUntil(
			"the holder has had what it takes to delete the claimant's broadcast position",
			() => watch.judged,
			broadcastThresholdMs(this.controls.leaseMs) +
				3 * sweepPeriodMs(TOPIC_AGE_MS) +
				this.controls.settleWithinMs,
			this.controls.clock,
		);
	}

	private async settle(
		claimant: LedgerInstance,
		{
			receipt,
			cache,
		}: {
			readonly receipt: LedgerDestination;
			readonly cache: LedgerDestination;
		},
	): Promise<void> {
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
			throw new UnreplicatedDeliveryError({
				messageId: held.id,
				deliveryCount: held.deliveryCount,
				onReplica,
			});
	}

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
