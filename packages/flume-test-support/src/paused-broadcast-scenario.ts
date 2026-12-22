import {
	BrokerFactory,
	broadcastThresholdMs,
	Clock,
	DeliveryMode,
	InstancePosition,
	JsonCodec,
	Random,
	Retention,
} from "@joaofnds/flume";
import { BroadcastPositions } from "./broadcast-positions";
import {
	DeliveryLedger,
	LedgerCounts,
	LedgerInstance,
} from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";
import { unknownGapsOf } from "./unknown-gaps";

export type PausedBroadcastRole = "paused" | "other";

export interface PausedBroadcastControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	/** How long the paused instance's position may take to be removed, at least the broadcast threshold, since a broker removes it only once it shows no activity for that long. */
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
/** A topic this young is swept often enough for the live instance to remove the paused one's position soon after the threshold. */
export const PAUSED_BROADCAST_TOPIC_AGE_MS = 60_000;

/** Pauses a broadcast instance until its position is removed, and resumes it. It must recreate the position, report a gap of unknown size, and take an event emitted afterwards along with the live instance, which must keep its own position. */
export async function pausedBroadcastScenario(
	controls: PausedBroadcastControls,
): Promise<PausedBroadcastEvidence> {
	if (controls.removedWithinMs < broadcastThresholdMs(controls.leaseMs))
		throw new RangeError(
			"the removal bound must allow for the broadcast threshold, since a broker removes a position only once it shows no activity for that long",
		);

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
	private awaitingResume = false;

	constructor(private readonly controls: PausedBroadcastControls) {
		this.ledger = new DeliveryLedger({
			clock: controls.clock,
			random: controls.random,
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<PausedBroadcastEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => {
					if (this.awaitingResume) await this.resume();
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
		const position = positionOf(paused.app, paused.destination);
		await this.takenByBoth(other, paused, BEFORE);

		await this.controls.pause(position);
		this.awaitingResume = true;
		await pollUntil(
			"the paused instance's position is removed",
			async () => !(await positions.has(position)),
			removedWithinMs,
			this.controls.clock,
		);

		await this.resume();
		await pollUntil(
			"the paused instance recreates its position",
			() => positions.has(position),
			settleWithinMs,
			this.controls.clock,
		);
		await pollUntil(
			"the subscription reports a gap of unknown size",
			() => unknownGapsOf(paused.app, paused.destination) > 0,
			settleWithinMs,
			this.controls.clock,
		);
		await this.takenByBoth(other, paused, AFTER);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });
		await requireBroadcastPositionKept(positions, other.app, other.destination);

		return {
			unknownGaps: unknownGapsOf(paused.app, paused.destination),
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
			this.controls.clock,
		);
	}

	private counts(other: Opened, paused: Opened, key: string): BroadcastCounts {
		return {
			paused: this.ledger.counts(paused.destination, key),
			other: this.ledger.counts(other.destination, key),
		};
	}

	private async resume(): Promise<void> {
		await this.controls.resume();
		this.awaitingResume = false;
	}

	private async open(role: PausedBroadcastRole): Promise<Opened> {
		const journal = new MemoryEffectJournal();
		const app = this.ledger.instance({
			namespace: "paused-broadcast",
			broker: this.controls.broker(role),
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic, {
			retention: Retention.window({ maxAgeMs: PAUSED_BROADCAST_TOPIC_AGE_MS }),
		});
		const destination = subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal,
			options: {
				delivery: DeliveryMode.Broadcast,
				leaseMs: this.controls.leaseMs,
			},
		});
		await app.flume.start();
		this.running.push(app);
		return { app, destination, journal };
	}
}
