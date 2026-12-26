import {
	BrokerFactory,
	Clock,
	DeliveryMode,
	JsonCodec,
	Random,
} from "@joaofnds/flume";
import {
	DeliveryLedger,
	elapsed,
	LedgerInstance,
	parseLedgerPayload,
	runThenCleanUp,
} from "@joaofnds/flume-test-support";
import { Deadline } from "@joaofnds/flume/adapter";

import { handlerMsOf, payloadOf } from "./traffic-mix";
import { UnconfirmedEmitsError } from "./unconfirmed-emits-error";

export const WORKERS = 4;

const SLOTS = 4;
const LOOK_AGAIN_AFTER_MS = 10;
const QUIET_PAST_LEASE_MS = 3_000;

export interface FleetControls {
	readonly clock: Clock;
	readonly random: Random;
	readonly broker: BrokerFactory;
	readonly topic: string;
	readonly leaseMs: number;
	readonly drainWithinMs: number;
}

export interface LoadSubscription {
	readonly name: string;
	readonly delivery: DeliveryMode;
}

/** A producer and four workers of one service, under a ledger that fails when an event is lost or repeated. */
export class LoadFleet {
	readonly emitMs: number[] = [];
	readonly deliveredMs: number[] = [];
	private readonly ledger: DeliveryLedger;
	private readonly producer: LedgerInstance;
	private readonly dueAtMs: number[] = [];
	private workers: readonly LedgerInstance[] = [];
	private handledCount = 0;

	private constructor(private readonly controls: FleetControls) {
		this.ledger = new DeliveryLedger({
			...controls,
			storedEvents: { has: async () => false },
		});
		this.producer = this.instance();
	}

	static run<T>(
		controls: FleetControls,
		load: (fleet: LoadFleet) => Promise<T>,
	): Promise<T> {
		const fleet = new LoadFleet(controls);
		return runThenCleanUp(async () => {
			await fleet.producer.flume.start();
			return load(fleet);
		}, [() => fleet.stopWorkers(), () => fleet.producer.flume.stop()]);
	}

	get handled(): number {
		return this.handledCount;
	}

	async startWorkers(
		subscriptions: readonly LoadSubscription[],
	): Promise<void> {
		this.workers = Array.from({ length: WORKERS }, () => this.instance());

		for (const worker of this.workers) {
			for (const subscription of subscriptions) {
				this.subscribe(worker, subscription);
			}
		}

		await Promise.all(this.workers.map(({ flume }) => flume.start()));
	}

	async stopWorkers(): Promise<void> {
		const workers = this.workers;

		this.workers = [];
		await Promise.all(workers.map(({ flume }) => flume.stop()));
	}

	/** Resolves with what went wrong, since a rejection that nothing awaits yet ends the process. */
	emit(dueAtMs: number): Promise<readonly unknown[]> {
		const { clock, topic } = this.controls;
		const index = this.dueAtMs.push(dueAtMs) - 1;
		const key = String(index);
		const payload = {
			ledgerTopic: topic,
			ledgerKey: key,
			body: payloadOf(index),
		};

		return this.producer.emit({ topic, key }, { payload }).then(
			() => {
				this.emitMs.push(clock.monotonicNow() - dueAtMs);
				return [];
			},
			(error: unknown) => [error],
		);
	}

	async confirmed(
		emits: readonly Promise<readonly unknown[]>[],
	): Promise<void> {
		const failuresOfEach = await Promise.all(emits);
		const failures = failuresOfEach.flat();
		if (failures.length > 0) throw new UnconfirmedEmitsError(failures);
	}

	/** Reads the ledger once the count is reached, since each reading walks every event it recorded. */
	async untilHandled(count: number): Promise<void> {
		const { clock, drainWithinMs } = this.controls;
		const deadline = new Deadline(clock, drainWithinMs);

		while (this.handledCount < count && !deadline.passed) {
			await elapsed(LOOK_AGAIN_AFTER_MS, clock);
		}

		await this.ledger.verifyNow();
	}

	/** A delivery whose acknowledgement was lost comes again once its lease ends. */
	async untilNothingRepeats(): Promise<void> {
		const quietFor = this.controls.leaseMs + QUIET_PAST_LEASE_MS;
		await this.ledger.verify({ within: 2 * quietFor, quietFor });
	}

	private instance(): LedgerInstance {
		const app = this.ledger.instance({
			namespace: "load",
			broker: this.controls.broker,
			codec: new JsonCodec(),
		});

		app.flume.topic(this.controls.topic);

		return app;
	}

	private subscribe(
		worker: LedgerInstance,
		{ name, delivery }: LoadSubscription,
	): void {
		const { topic, leaseMs } = this.controls;
		const destination = worker.subscribe(
			{ topic, name },
			{
				delivery,
				leaseMs,
				slots: SLOTS,
				handler: {
					handle: async ({ payload }) => {
						const parsed = parseLedgerPayload(payload);

						await this.handle(Number(parsed.ledgerKey));
						this.ledger.observe({
							destination,
							key: parsed.ledgerKey,
							kind: "effect",
							recordId: parsed.ledgerKey,
						});
						this.handledCount += 1;
					},
				},
			},
		);
	}

	private async handle(index: number): Promise<void> {
		this.deliveredMs.push(
			this.controls.clock.monotonicNow() - this.dueAtMs[index],
		);
		await elapsed(handlerMsOf(index), this.controls.clock);
	}
}
