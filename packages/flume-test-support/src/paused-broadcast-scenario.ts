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
	InstancePosition,
} from "@joaofnds/flume/adapter";

import { BroadcastPositions } from "./broadcast-positions";
import { DeliveryLedger } from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "./kept-broadcast-position";
import { LedgerDestination } from "./ledger-destination";
import { LedgerCounts } from "./ledger-evidence";
import { LedgerInstance } from "./ledger-instance";
import { Pause } from "./pause";
import { pollUntil } from "./poll-until";
import { QUIET_MS } from "./quiet-window";
import { runThenCleanUp } from "./run-then-clean-up";
import { RunningInstances } from "./running-instances";
import { StoredEvents } from "./stored-events";
import { unknownGapsOf } from "./unknown-gaps";

export type PausedBroadcastRole = "paused" | "other";

export interface PausedBroadcastControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	readonly removedWithinMs: number;
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly positions: BroadcastPositions;
	broker(role: PausedBroadcastRole): BrokerFactory;
	pause(position: InstancePosition): Promise<void>;
	resume(): Promise<void>;
}

export interface BroadcastCounts {
	readonly paused: LedgerCounts;
	readonly other: LedgerCounts;
}

export interface PausedBroadcastEvidence {
	readonly unknownGaps: number;
	readonly before: BroadcastCounts;
	readonly after: BroadcastCounts;
}

const BEFORE = "before";
const AFTER = "after";
const SUBSCRIPTION = "cache";
export const PAUSED_BROADCAST_TOPIC_AGE_MS = 60_000;

export async function pausedBroadcastScenario(
	controls: PausedBroadcastControls,
): Promise<PausedBroadcastEvidence> {
	if (controls.removedWithinMs < broadcastThresholdMs(controls.leaseMs)) {
		throw new RangeError(
			"the removal bound must allow for the broadcast threshold, since a broker removes a position only once it shows no activity for that long",
		);
	}

	return new PausedBroadcastRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
	readonly journal: MemoryEffectJournal;
}

type EachOpened = Readonly<Record<PausedBroadcastRole, Opened>>;

class PausedBroadcastRun {
	private readonly codec = new JsonCodec();
	private readonly running = new RunningInstances();
	private readonly ledger: DeliveryLedger;
	private readonly pause: Pause;

	constructor(private readonly controls: PausedBroadcastControls) {
		this.pause = new Pause(() => controls.resume());
		this.ledger = new DeliveryLedger(controls);
	}

	result(): Promise<PausedBroadcastEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[() => this.pause.end(), () => this.running.stopAll()],
		);
	}

	private async run(): Promise<PausedBroadcastEvidence> {
		const { removedWithinMs, settleWithinMs, positions } = this.controls;
		const other = await this.open("other");
		const paused = await this.open("paused");
		const each = { other, paused };
		const position = positionOf(paused.app, paused.destination);

		await this.takenByBoth(each, BEFORE);

		await this.pause.begin(() => this.controls.pause(position));
		await pollUntil(
			"the paused instance's position is removed",
			async () => {
				const kept = await positions.has(position);
				return !kept;
			},
			removedWithinMs,
			this.controls.clock,
		);

		await this.pause.end();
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
		await this.takenByBoth(each, AFTER);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });
		await requireBroadcastPositionKept(positions, other.app, other.destination);

		return {
			unknownGaps: unknownGapsOf(paused.app, paused.destination),
			before: this.counts(each, BEFORE),
			after: this.counts(each, AFTER),
		};
	}

	private async takenByBoth(
		{ other, paused }: EachOpened,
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

	private counts({ other, paused }: EachOpened, key: string): BroadcastCounts {
		return {
			paused: this.ledger.counts(paused.destination, key),
			other: this.ledger.counts(other.destination, key),
		};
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

		await this.running.start(app);

		return { app, destination, journal };
	}
}
