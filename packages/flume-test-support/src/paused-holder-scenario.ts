import { BrokerFactory, Clock, JsonCodec, Random } from "@joaofnds/flume";
import { extensionIntervalMs, Hold } from "@joaofnds/flume/adapter";

import { DeliveryLedger } from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { subscribeEffects } from "./effect-subscription";
import { elapsed } from "./elapsed";
import { HeldHandler } from "./held-handler";
import { LedgerDestination } from "./ledger-destination";
import { LedgerCounts } from "./ledger-evidence";
import { LedgerInstance } from "./ledger-instance";
import { Pause } from "./pause";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { RecordedSettlements } from "./recorded-settlements";
import { runThenCleanUp } from "./run-then-clean-up";
import { RunningInstances } from "./running-instances";
import { everythingSettled, nothingPending } from "./settled-deliveries";
import { StoredEvents } from "./stored-events";
import { TappedBroker } from "./tapped-broker";

export type PausedHolderRole = "paused" | "other";

export interface PausedHolderControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly topic: string;
	readonly leaseMs: number;
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly pending: PendingDeliveries;
	broker(role: PausedHolderRole): BrokerFactory;
	pause(): Promise<void>;
	resume(): Promise<void>;
}

export interface PausedHolderEvidence {
	readonly held: LedgerCounts;
	readonly extensionsOnceFenced: readonly Hold[];
	readonly acknowledgements: number;
	readonly handBacks: number;
}

const HELD = "held";
const SUBSCRIPTION = "receipt";

export async function pausedHolderScenario(
	controls: PausedHolderControls,
): Promise<PausedHolderEvidence> {
	if (controls.settleWithinMs <= controls.leaseMs) {
		throw new RangeError(
			"the settle bound must exceed the lease, since the other instance takes the event only once the paused one's lease ends",
		);
	}

	return new PausedHolderRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
}

class PausedHolderRun {
	private readonly codec = new JsonCodec();
	private readonly journal = new MemoryEffectJournal();
	private readonly handler = new HeldHandler();
	private readonly settlements = new RecordedSettlements();
	private readonly running = new RunningInstances();
	private readonly ledger: DeliveryLedger;
	private readonly pause: Pause;

	constructor(private readonly controls: PausedHolderControls) {
		this.pause = new Pause(() => controls.resume());
		this.ledger = new DeliveryLedger(controls);
	}

	result(): Promise<PausedHolderEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => this.handler.release(),
				() => this.pause.end(),
				() => this.running.stopAll(),
			],
		);
	}

	private async run(): Promise<PausedHolderEvidence> {
		const { topic, settleWithinMs } = this.controls;
		const holder = this.open("paused");

		await this.running.start(holder.app);
		await holder.app.emit({ topic, key: HELD });
		await pollUntil(
			"the paused instance's handler runs",
			() => this.handler.running > 0,
			settleWithinMs,
			this.controls.clock,
		);

		const other = await this.ledger.duringFault({}, () =>
			this.takeOverWhilePaused(),
		);

		await pollUntil(
			"the paused instance finds the delivery fenced",
			() => this.extensionsOnceFenced().length > 0,
			settleWithinMs,
			this.controls.clock,
		);
		await elapsed(
			2 * extensionIntervalMs(this.controls.leaseMs),
			this.controls.clock,
		);
		this.handler.release();
		await pollUntil(
			"the paused instance acknowledges the event",
			() => this.settlements.acknowledgements > 0,
			settleWithinMs,
			this.controls.clock,
		);
		await everythingSettled(this.ledger, this.controls, [other.destination]);

		return {
			held: this.ledger.counts(other.destination, HELD),
			extensionsOnceFenced: this.extensionsOnceFenced(),
			acknowledgements: this.settlements.acknowledgements,
			handBacks: this.settlements.handBacks,
		};
	}

	private async takeOverWhilePaused(): Promise<Opened> {
		await this.pause.begin(() => this.controls.pause());

		const other = this.open("other");

		await this.running.start(other.app);
		await pollUntil(
			"the other instance takes the event to its effect",
			() => this.journal.records(HELD).length > 0,
			this.controls.settleWithinMs,
			this.controls.clock,
		);
		await nothingPending(this.controls, [other.destination]);
		await this.pause.end();

		return other;
	}

	private extensionsOnceFenced(): readonly Hold[] {
		const fenced = this.settlements.extensions.indexOf("fenced");
		return fenced === -1 ? [] : this.settlements.extensions.slice(fenced);
	}

	private open(role: PausedHolderRole): Opened {
		const broker = this.controls.broker(role);
		const app = this.ledger.instance({
			namespace: "paused-holder",
			broker:
				role === "paused"
					? (instance) =>
							new TappedBroker(broker(instance), {
								delivered: (_sub, message) => this.settlements.record(message),
							})
					: broker,
			codec: this.codec,
		});

		app.flume.topic(this.controls.topic);

		const destination = subscribeEffects({
			ledger: this.ledger,
			app,
			subscription: { topic: this.controls.topic, name: SUBSCRIPTION },
			journal: this.journal,
			options: { leaseMs: this.controls.leaseMs },
			beforeEffect: async () => {
				if (role === "paused") await this.handler.handle();
			},
		});

		return { app, destination };
	}
}
