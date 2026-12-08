import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	JsonCodec,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import { ConnectedWatch } from "./connected-watch";
import { DeliveryLedger, LedgerInstance } from "./delivery-ledger";
import { EffectJournal, MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { requireBroadcastPositionKept } from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { pollUntil } from "./poll-until";
import { ReportedGapError } from "./reported-gap-error";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";

export interface FaultUnderLoadControls {
	readonly topic: string;
	readonly leaseMs: number;
	/** How long a confirmed emit may take to reach its effect. It must exceed the lease, since a delivery in flight at the fault comes again only once its lease ends. */
	readonly deliverWithinMs: number;
	/** How long the broker may take to confirm an emit before the fault, to confirm one again after it, and the instance to report itself connected again. */
	readonly confirmAgainWithinMs: number;
	readonly broker: BrokerFactory;
	readonly storedEvents: StoredEvents;
	readonly positions: BroadcastPositions;
	/** Where the handler writes its effects. An in-memory journal by default. */
	readonly journal?: EffectJournal;
	/** Breaks the broker's connections, or the broker itself, and resolves once the broker serves again. */
	fault(): Promise<void>;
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

const EMIT_INTERVAL_MS = 20;
const QUIET_MS = 1_000;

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

class FaultUnderLoadRun {
	private readonly clock = new SystemClock();
	private readonly ledger: DeliveryLedger;
	private readonly app: LedgerInstance;
	private readonly journal: EffectJournal;
	/** Settles once the fault resolves. Until then the broker may serve no reads, so the ledger reads it apart from flume only afterwards. */
	private faultOver: Promise<void> = Promise.resolve();

	constructor(private readonly controls: FaultUnderLoadControls) {
		this.ledger = new DeliveryLedger({
			clock: this.clock,
			random: new SystemRandom(),
			storedEvents: {
				has: async (query) => {
					await this.faultOver;
					return controls.storedEvents.has(query);
				},
			},
		});
		this.app = this.ledger.instance({
			namespace: "fault-under-load",
			broker: controls.broker,
			codec: new JsonCodec(),
		});
		this.journal = controls.journal ?? new MemoryEffectJournal();
	}

	async result(): Promise<FaultUnderLoadEvidence> {
		this.app.flume.topic(this.controls.topic);
		this.subscribe({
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
			this.clock,
		);
		const producer = new Producer(this.app, this.controls.topic, this.clock);

		return runThenCleanUp(
			() => this.run(watch, producer, cache),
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
		});
	}

	private async run(
		watch: ConnectedWatch,
		producer: Producer,
		cache: LedgerDestination,
	): Promise<FaultUnderLoadEvidence> {
		await pollUntil(
			"an emit is confirmed before the fault",
			() => this.confirmed(producer.keys) > 0,
			this.controls.confirmAgainWithinMs,
		);
		const faultStart = producer.keys.length;
		this.faultOver = this.controls.fault();
		await this.faultOver;
		await pollUntil(
			"an emit is confirmed after the fault",
			() => this.confirmed(producer.keys.slice(faultStart)) > 0,
			this.controls.confirmAgainWithinMs,
		);
		await pollUntil(
			"the instance reports itself connected after the fault",
			() => this.app.flume.status().connected,
			this.controls.confirmAgainWithinMs,
		);
		await producer.stop();
		await this.ledger.verify({
			within: this.controls.deliverWithinMs,
			quietFor: QUIET_MS,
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

/** Emits a new key every few milliseconds until stopped, and settles every emit it started. */
class Producer {
	readonly keys: string[] = [];
	/** Each emit's failure that came from something other than the publish, handled as the emit starts so a refusal never goes unhandled. */
	private readonly failures: Promise<readonly unknown[]>[] = [];
	private readonly stopped = Promise.withResolvers<void>();
	private readonly running: Promise<void>;
	private stopping?: Promise<readonly unknown[]>;

	constructor(
		private readonly app: LedgerInstance,
		private readonly topic: string,
		private readonly clock: Clock,
	) {
		this.running = this.produce();
	}

	/** Stops producing, settles every emit, and returns each emit's failure that came from something other than the publish. */
	stop(): Promise<readonly unknown[]> {
		this.stopping ??= this.settle();
		return this.stopping;
	}

	private async settle(): Promise<readonly unknown[]> {
		this.stopped.resolve();
		await this.running;
		return (await Promise.all(this.failures)).flat();
	}

	private async produce(): Promise<void> {
		let producing = true;
		void this.stopped.promise.then(() => {
			producing = false;
		});
		while (producing) {
			const key = `e${this.keys.length}`;
			this.keys.push(key);
			this.failures.push(
				this.app
					.emit({ topic: this.topic, key }, { allowRedelivery: true })
					.then(
						() => [],
						(error: unknown) => (isPublishFailure(error) ? [] : [error]),
					),
			);
			const interval = Promise.withResolvers<void>();
			const cancel = this.clock.after(EMIT_INTERVAL_MS, interval.resolve);
			await Promise.race([this.stopped.promise, interval.promise]);
			cancel();
		}
	}
}

function isPublishFailure(error: unknown): boolean {
	return (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	);
}
