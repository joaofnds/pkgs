import {
	BrokerFactory,
	DeliveryMode,
	InstancePosition,
	JsonCodec,
	Retention,
	SubscriptionAddress,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import {
	DeliveryLedger,
	LedgerCounts,
	LedgerInstance,
} from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { LedgerDestination } from "./ledger-destination";
import { ledgerKeyOf } from "./ledger-key";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";

export type PausedBroadcastRole = "paused" | "other";

export interface PausedBroadcastControls {
	readonly topic: string;
	readonly leaseMs: number;
	/** How long the paused instance's position may take to be removed. A broker removes it only once it shows no activity for the broadcast threshold, three leases. */
	readonly removedWithinMs: number;
	/** How long each other step may take. */
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly positions: BroadcastPositions;
	/** The broker each instance runs on: the one paused past the threshold, and the one that stays live. */
	broker(role: PausedBroadcastRole): BrokerFactory;
	/** Stops the paused instance's traffic with the broker both ways, as a process its host pauses sends and reads nothing. */
	pause(position: InstancePosition): Promise<void>;
	/** Lets the paused instance's traffic through again. */
	resume(): Promise<void>;
}

/** What the ledger saw for one event at each instance. */
export interface BroadcastCounts {
	readonly paused: LedgerCounts;
	readonly other: LedgerCounts;
}

export interface PausedBroadcastEvidence {
	/** How many gaps of unknown size the subscription reports once the paused instance recreated its position. */
	readonly unknownGaps: number;
	/** An event both instances took before the pause. */
	readonly before: BroadcastCounts;
	/** An event emitted once the paused instance recreated its position. */
	readonly after: BroadcastCounts;
}

const BEFORE = "before";
const AFTER = "after";
const SUBSCRIPTION = "cache";
const QUIET_MS = 1_000;
/** A topic this young is swept every 6 s, so the live instance observes the paused one's position often enough to remove it soon after the threshold. */
const TOPIC_AGE_MS = 60_000;

/** Pauses a broadcast instance until its position is removed, and resumes it. It must recreate the position, report a gap of unknown size, and take an event emitted afterwards along with the live instance. */
export async function pausedBroadcastScenario(
	controls: PausedBroadcastControls,
): Promise<PausedBroadcastEvidence> {
	return new PausedBroadcastRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
	readonly journal: MemoryEffectJournal;
}

class PausedBroadcastRun {
	private readonly codec = new JsonCodec();
	private readonly running: LedgerInstance[] = [];
	private readonly ledger: DeliveryLedger;
	private paused = false;

	constructor(private readonly controls: PausedBroadcastControls) {
		this.ledger = new DeliveryLedger({
			clock: new SystemClock(),
			random: new SystemRandom(),
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<PausedBroadcastEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => {
					if (this.paused) await this.resume();
				},
				async () => {
					for (const app of this.running.splice(0)) await app.flume.stop();
				},
			],
		);
	}

	private async run(): Promise<PausedBroadcastEvidence> {
		const { removedWithinMs, settleWithinMs, positions } = this.controls;
		const other = await this.open("other");
		const paused = await this.open("paused");
		const position = positionOf(paused);
		await this.takenByBoth(other, paused, BEFORE);

		await this.controls.pause(position);
		this.paused = true;
		await pollUntil(
			"the paused instance's position is removed",
			async () => !(await positions.has(position)),
			removedWithinMs,
		);

		await this.resume();
		await pollUntil(
			"the paused instance recreates its position",
			() => positions.has(position),
			settleWithinMs,
		);
		await pollUntil(
			"the subscription reports a gap of unknown size",
			() => this.unknownGaps(paused.app) > 0,
			settleWithinMs,
		);
		await this.takenByBoth(other, paused, AFTER);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });

		return {
			unknownGaps: this.unknownGaps(paused.app),
			before: this.counts(other, paused, BEFORE),
			after: this.counts(other, paused, AFTER),
		};
	}

	private async takenByBoth(
		other: Opened,
		paused: Opened,
		key: string,
	): Promise<void> {
		await other.app.emit({ topic: this.controls.topic, key });
		await pollUntil(
			`both instances take the ${key} event to its effect`,
			() =>
				other.journal.records(key).length > 0 &&
				paused.journal.records(key).length > 0,
			this.controls.settleWithinMs,
		);
	}

	private counts(other: Opened, paused: Opened, key: string): BroadcastCounts {
		return {
			paused: this.ledger.counts(paused.destination, key),
			other: this.ledger.counts(other.destination, key),
		};
	}

	private unknownGaps(app: LedgerInstance): number {
		return app.flume
			.status()
			.gaps.filter(({ subscription }) => subscription === SUBSCRIPTION)
			.reduce((total, gap) => total + gap.unknown.count, 0);
	}

	private async resume(): Promise<void> {
		await this.controls.resume();
		this.paused = false;
	}

	private async open(role: PausedBroadcastRole): Promise<Opened> {
		const journal = new MemoryEffectJournal();
		const app = this.ledger.instance({
			namespace: "paused-broadcast",
			broker: this.controls.broker(role),
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic, {
			retention: Retention.window({ maxAgeMs: TOPIC_AGE_MS }),
		});
		const destination: LedgerDestination = app.subscribe(
			{ topic: this.controls.topic, name: SUBSCRIPTION },
			{
				delivery: DeliveryMode.Broadcast,
				leaseMs: this.controls.leaseMs,
				handler: {
					handle: async (event) => {
						const key = ledgerKeyOf(event.payload);
						journal.commit(key);
						for (const recordId of journal.records(key))
							this.ledger.observe({
								destination,
								key,
								kind: "effect",
								recordId,
							});
					},
				},
			},
		);
		await app.flume.start();
		this.running.push(app);
		return { app, destination, journal };
	}
}

function positionOf({ app, destination }: Opened): InstancePosition {
	return {
		subscription: new SubscriptionAddress({
			topic: new Topic(destination.topic),
			namespace: destination.namespace,
			name: destination.subscription,
		}),
		instanceId: app.flume.instanceId,
	};
}
