import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	JsonCodec,
	Random,
	Retention,
} from "@joaofnds/flume";
import {
	broadcastThresholdMs,
	DeliveredMessage,
	extensionIntervalMs,
	Hold,
	PositionObservation,
} from "@joaofnds/flume/adapter";
import { sweepPeriodMs } from "@joaofnds/flume/adapter/testing";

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
import { readLedgerPayload } from "./ledger-payload";
import { LostConfirmedEmitsError } from "./lost-confirmed-emits-error";
import { Pause } from "./pause";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { PositionWatch } from "./position-watch";
import { RecordedSettlements } from "./recorded-settlements";
import { runThenCleanUp } from "./run-then-clean-up";
import { RunningInstances } from "./running-instances";
import { everythingSettled } from "./settled-deliveries";
import { SteadyProducer } from "./steady-producer";
import { StoredEvents } from "./stored-events";
import { TappedBroker } from "./tapped-broker";
import { UnhandedSettlementError } from "./unhanded-settlement-error";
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

interface Destinations {
	readonly receipt: LedgerDestination;
	readonly cache: LedgerDestination;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";
const BROADCAST = "cache";
const NAMESPACE = "failover";
const TOPIC_AGE_MS = 60_000;

export async function failoverScenario(
	controls: FailoverControls,
): Promise<FailoverEvidence> {
	if (controls.settleWithinMs <= controls.leaseMs) {
		throw new RangeError(
			"the settle bound must exceed the lease, since the claimant takes the held event only once the holder's lease ends",
		);
	}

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
	private readonly running = new RunningInstances();
	private heldMessage?: DeliveredMessage;
	private producer?: SteadyProducer;
	private positionWatch?: PositionWatch;
	private readonly stall: Pause;

	constructor(private readonly controls: FailoverControls) {
		this.stall = new Pause(() => controls.resumeHolder());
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
				() => this.stall.end(),
				async () => this.producer?.finish(),
				() => this.running.stopAll(),
			],
		);
	}

	private async run(): Promise<FailoverEvidence> {
		const holder = this.open("holder");
		const receipt = this.subscribeReceipt(holder, "holder");

		await this.running.start(holder);
		await this.holdEvent(holder);

		const claimant = this.open("claimant");

		this.subscribeReceipt(claimant, "claimant");

		const cache = this.subscribeBroadcast(claimant);

		await this.running.start(claimant);

		const producer = await this.loadFrom(claimant);

		await this.controls.stopReplication();

		const deliveredBefore = await this.loseUnreplicated({ receipt, cache });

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

	private async loseUnreplicated({
		receipt,
		cache,
	}: Destinations): Promise<number> {
		const settled = new Map([
			[destinationId(receipt), await this.keysSettledOnReplica(receipt)],
			[destinationId(cache), await this.keysSettledOnReplica(cache)],
		]);
		return this.ledger.duringFault(
			{
				losesUnconfirmed: true,
				holdsSettled: (destination, key) => {
					const keys = settled.get(destinationId(destination));
					if (keys === undefined) return false;

					return keys.has(key);
				},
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
		{ receipt, cache }: Destinations,
	): Promise<void> {
		await everythingSettled(this.ledger, this.controls, [receipt, cache]);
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
		await this.stall.begin(() => this.controls.stallHolder());
		await pollUntil(
			"the claimant takes the held event to its effect",
			() => this.journal.records(HELD).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await this.requireReplicaHoldsHeld(receipt);

		const counts = this.ledger.counts(receipt, HELD);

		await this.controls.failover();

		return counts.deliveries;
	}

	private async keysSettledOnReplica(
		destination: LedgerDestination,
	): Promise<ReadonlySet<string>> {
		const ids = await this.controls.settledOnReplica(destination);
		return new Set(ids.map((id) => this.requireKey(id)));
	}

	private requireKey(messageId: string): string {
		const key = this.keysById.get(messageId);
		if (key === undefined) throw new UnhandedSettlementError(messageId);

		return key;
	}

	private async resumeHolder(): Promise<number> {
		const answeredBefore = this.settlements.extensionsAnswered;

		await this.stall.end();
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
		if (onReplica !== held.deliveryCount) {
			throw new UnreplicatedDeliveryError({
				messageId: held.id,
				deliveryCount: held.deliveryCount,
				onReplica,
			});
		}
	}

	private async requireConfirmedStored(keys: readonly string[]): Promise<void> {
		const confirmed = this.ledger.confirmedEvents(
			keys.map((key) => ({ topic: this.controls.topic, key })),
		);

		const lost: string[] = [];

		for (const [key, event] of confirmed) {
			const stored = await this.controls.storedEvents.has(event);
			if (!stored) lost.push(key);
		}

		if (lost.length > 0) throw new LostConfirmedEmitsError(lost);
	}

	private requireHeldMessage(): DeliveredMessage {
		if (this.heldMessage === undefined) {
			throw new Error("the holder recorded no delivery of the held event");
		}

		return this.heldMessage;
	}

	private stored(keys: readonly string[]): number {
		return keys.filter((key) => {
			const outcome = this.ledger.maybeOutcome({
				topic: this.controls.topic,
				key,
			});
			return outcome === "confirmed" || outcome === "found";
		}).length;
	}

	private open(role: FailoverRole): LedgerInstance {
		const broker = this.controls.broker(role);
		const app = this.ledger.instance({
			namespace: NAMESPACE,
			broker: (instance) =>
				new TappedBroker(broker(instance), {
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
		const parsed = readLedgerPayload(message.body, this.codec);

		this.keysById.set(message.id, parsed.ledgerKey);

		if (role !== "holder" || parsed.ledgerKey !== HELD) return message;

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
}
