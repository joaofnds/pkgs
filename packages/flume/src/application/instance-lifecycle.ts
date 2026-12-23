import { rejections } from "../mechanism/rejections";
import { untilAborted } from "../mechanism/until-aborted";
import { Broker } from "../ports/consumer";
import { closeAfter } from "./broker-connection";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { DriftRecord } from "./drift-record";
import { InstanceWork } from "./instance-work";
import { Registrations } from "./registrations";
import { ReservedTimers } from "./reserved-deadline";
import { RetentionSweeper } from "./retention-sweeper";
import { ServerClock } from "./server-clock";
import { StartSignals } from "./start-plan";
import { StopFailedError } from "./stop-failed-error";
import { TopologyUpkeep } from "./topology-upkeep";
import { Worker } from "./worker";

export interface InstanceLifecycleOptions {
	readonly broker: Broker;
	readonly work: InstanceWork;
	readonly registrations: Registrations;
	readonly serverClock: ServerClock;
	readonly declarer: Declarer;
	readonly drift: DriftRecord;
	readonly topics: DeclaredTopics;
	readonly worker: Worker;
	readonly upkeep: TopologyUpkeep;
	readonly sweeper: RetentionSweeper;
}

interface InstanceStart {
	readonly mode: DeclarationMode;
	readonly timers: ReservedTimers;
	readonly signal?: AbortSignal;
}

/** Takes an instance from its connection to consuming, and back to closed. */
export class InstanceLifecycle {
	constructor(private readonly options: InstanceLifecycleOptions) {}

	start({ mode, timers, signal }: InstanceStart): Promise<void> {
		const { work } = this.options;

		return work.start(() =>
			work.within(timers, signal, (bounded) => this.run(mode, timers, bounded)),
		);
	}

	async stop(timers: ReservedTimers): Promise<void> {
		const { broker, work } = this.options;

		try {
			await work.stop(timers.deadline);
			const windingDown = await this.windDown(timers);
			const closing = await Promise.allSettled([broker.close(timers.deadline)]);

			refuseFailed([...windingDown, ...closing]);
		} finally {
			timers.cancel();
		}
	}

	private async run(
		mode: DeclarationMode,
		timers: ReservedTimers,
		signal: AbortSignal,
	): Promise<void> {
		const { broker, serverClock, work } = this.options;

		try {
			await broker.connect(signal);
			await untilAborted(serverClock.sample(), signal);
			const outcome = await untilAborted(this.settled(mode), signal);

			this.record(outcome);

			await this.consume(outcome, mode, {
				cutoff: AbortSignal.any([signal, timers.cutoff]),
				deadline: timers.deadline,
			});
		} catch (failure) {
			if (work.stopped) throw failure;

			await closeAfter(failure, broker, signal);
		}
	}

	private settled(mode: DeclarationMode): Promise<DeclarationOutcome> {
		const { declarer, registrations } = this.options;
		const declaration = registrations.declaration();

		return mode === "verify"
			? declarer.verify(declaration)
			: declarer.declareToStart(declaration);
	}

	private record(outcome: DeclarationOutcome): void {
		const { drift, topics } = this.options;

		drift.add(outcome.drift);
		for (const { topic } of outcome.endedTopics) topics.forget(topic);
		topics.govern(outcome.retentions);
	}

	private async consume(
		outcome: DeclarationOutcome,
		mode: DeclarationMode,
		signals: StartSignals,
	): Promise<void> {
		const { worker, upkeep, sweeper } = this.options;
		const { waiting, ended, terms, retentions } = outcome;
		const refused = outcome.refusedPositions.map(
			({ subscription }) => subscription,
		);

		await worker.start(
			{ waiting: [...waiting, ...refused], ended, terms, retentions },
			signals,
		);
		upkeep.start({ undeclared: waiting, refusedPosition: refused }, mode);
		sweeper.start();
	}

	private windDown({
		cutoff,
		deadline,
	}: ReservedTimers): Promise<PromiseSettledResult<void>[]> {
		const { worker, upkeep, sweeper } = this.options;
		const stopping = untilAborted(worker.stop(cutoff), deadline);

		upkeep.stop();
		sweeper.stop();

		return Promise.allSettled([
			stopping,
			upkeep.drained(deadline),
			sweeper.drained(deadline),
		]);
	}
}

function refuseFailed(results: readonly PromiseSettledResult<void>[]): void {
	const failures = [...new Set(rejections(results))];
	if (failures.length > 1) throw new StopFailedError(failures);

	if (failures.length === 1) throw failures[0];
}
