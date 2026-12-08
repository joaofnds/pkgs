import {
	BrokerFactory,
	Codec,
	JsonCodec,
	PermanentFailure,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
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

export type DeliveryEvidencePhase = "initial" | "restart";

export interface DeliveryEvidenceControls {
	readonly topic: string;
	readonly leaseMs: number;
	/** How long an event may take to take effect or be parked. When the run interrupts a handler, it must exceed the lease, since the interrupted event comes again only once its lease ends. */
	readonly settleWithinMs: number;
	/** Whether the cut lands while a handler runs, before its event is acknowledged, rather than once every event is settled. */
	readonly interruptBeforeAck: boolean;
	readonly storedEvents: StoredEvents;
	/** The broker each instance runs on: the first, and the one started again after the cut. */
	broker(phase: DeliveryEvidencePhase): BrokerFactory;
	/** Cuts the first instance off from the broker, as a process that dies does. */
	cut(): Promise<void>;
}

/** What the ledger saw for each event. */
export interface DeliveryEvidence {
	/** An event its handler takes effect for. */
	readonly normal: LedgerCounts;
	/** An event its handler refuses for good, so it is parked. */
	readonly parked: LedgerCounts;
	/** An event whose handler the cut interrupts, emitted only when `interruptBeforeAck` holds. */
	readonly interrupted: LedgerCounts;
}

const NORMAL = "normal";
const PARKED = "parked";
const INTERRUPTED = "interrupted";
const SUBSCRIPTION = "receipt";
const QUIET_MS = 1_000;
const PARKED_LIMIT = 10;

/** Settles a normal and a poisoned event, cuts the broker, optionally while a third event's handler runs, and starts the instance again. Every event must take effect or be parked once, and the interrupted one must come again and take effect once. */
export async function deliveryEvidenceScenario(
	controls: DeliveryEvidenceControls,
): Promise<DeliveryEvidence> {
	if (
		controls.interruptBeforeAck &&
		controls.settleWithinMs <= controls.leaseMs
	)
		throw new RangeError(
			"the settle bound must exceed the lease, since the interrupted event comes again only once its lease ends",
		);

	return new DeliveryEvidenceRun(controls).result();
}

interface Opened {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
}

class DeliveryEvidenceRun {
	private readonly codec = new JsonCodec();
	private readonly journal = new MemoryEffectJournal();
	private readonly cut = Promise.withResolvers<void>();
	private readonly running: LedgerInstance[] = [];
	private readonly ledger: DeliveryLedger;
	private interruptedRunning = false;

	constructor(private readonly controls: DeliveryEvidenceControls) {
		this.ledger = new DeliveryLedger({
			clock: new SystemClock(),
			random: new SystemRandom(),
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<DeliveryEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[
				async () => this.cut.resolve(),
				async () => {
					for (const app of this.running.splice(0)) await app.flume.stop();
				},
			],
		);
	}

	private async run(): Promise<DeliveryEvidence> {
		const initial = await this.open("initial");
		await this.settleBeforeTheCut(initial.app);
		await this.controls.cut();
		this.cut.resolve();
		this.running.splice(this.running.indexOf(initial.app), 1);
		await initial.app.flume.stop();

		const restart = await this.open("restart");
		await this.observeParking(restart);
		await this.ledger.verify({
			within: this.controls.settleWithinMs,
			quietFor: QUIET_MS,
		});
		await this.observeParking(restart);
		await this.ledger.verify({ within: 0 });

		return {
			normal: this.ledger.counts(restart.destination, NORMAL),
			parked: this.ledger.counts(restart.destination, PARKED),
			interrupted: this.ledger.counts(restart.destination, INTERRUPTED),
		};
	}

	private async settleBeforeTheCut(app: LedgerInstance): Promise<void> {
		const topic = this.controls.topic;
		await app.emit({ topic, key: NORMAL });
		await app.emit({ topic, key: PARKED });
		await pollUntil(
			"the normal event takes effect and the poisoned one is parked",
			async () =>
				this.journal.records(NORMAL).length > 0 &&
				(await this.parked(app)).length > 0,
			this.controls.settleWithinMs,
		);
		if (!this.controls.interruptBeforeAck) return;

		await app.emit({ topic, key: INTERRUPTED }, { allowRedelivery: true });
		await pollUntil(
			"the interrupted event's handler runs",
			() => this.interruptedRunning,
			this.controls.settleWithinMs,
		);
	}

	private async open(phase: DeliveryEvidencePhase): Promise<Opened> {
		const app = this.ledger.instance({
			namespace: "delivery-evidence",
			broker: this.controls.broker(phase),
			codec: this.codec,
		});
		app.flume.topic(this.controls.topic);
		const destination: LedgerDestination = app.subscribe(
			{ topic: this.controls.topic, name: SUBSCRIPTION },
			{
				leaseMs: this.controls.leaseMs,
				handler: {
					handle: async (event) => {
						const key = ledgerKeyOf(event.payload);
						await this.handle(phase, key);
						for (const recordId of this.journal.records(key))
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
		return { app, destination };
	}

	private async handle(phase: DeliveryEvidencePhase, key: string) {
		if (key === PARKED)
			throw new PermanentFailure("the handler refuses this event");
		if (key === INTERRUPTED && phase === "initial") {
			this.interruptedRunning = true;
			await this.cut.promise;
			throw new Error("the cut ended the handler before it finished");
		}

		this.journal.commit(key);
	}

	private parked(app: LedgerInstance) {
		return app.flume.parked(this.controls.topic, SUBSCRIPTION, {
			limit: PARKED_LIMIT,
		});
	}

	private async observeParking({ app, destination }: Opened): Promise<void> {
		for (const parked of await this.parked(app)) {
			if (parked.kind !== "dead-letter")
				throw new Error("the broker parked a record it could not read", {
					cause: parked.error,
				});
			this.ledger.observe({
				destination,
				key: keyOfParked(this.codec, parked.body),
				kind: "parking",
				recordId: parked.position,
			});
		}
	}
}

function keyOfParked(codec: Codec, body: Uint8Array): string {
	return ledgerKeyOf(codec.decode(Envelope.parse(body).payload));
}
