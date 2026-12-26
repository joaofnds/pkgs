import { rejections } from "../mechanism/rejections";
import { untilAborted } from "../mechanism/until-aborted";
import { Broker } from "../ports/consumer";
import { throwAfterClosing } from "./broker-connection";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclarationRules } from "./declaration-rules";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { DriftRecord } from "./drift-record";
import { InstanceWork } from "./instance-work";
import { OutageBuffer } from "./outage-buffer";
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
	readonly outageBuffer: OutageBuffer;
	readonly worker: Worker;
	readonly upkeep: TopologyUpkeep;
	readonly sweeper: RetentionSweeper;
}

interface InstanceStart {
	readonly mode: DeclarationMode;
	readonly timers: ReservedTimers;
	readonly signal?: AbortSignal;
}

export class InstanceLifecycle {
	constructor(private readonly options: InstanceLifecycleOptions) {}

	start({ mode, timers, signal }: InstanceStart): Promise<void> {
		return this.options.work.start(() =>
			this.options.work.within(timers, signal, (bounded) =>
				this.run(mode, timers, bounded),
			),
		);
	}

	async stop(timers: ReservedTimers): Promise<void> {
		const { broker, work, outageBuffer } = this.options;
		try {
			await work.stop(timers.deadline);

			const windingDown = await this.windDown(timers);
			await outageBuffer.close(timers.cutoff);
			const closing = await Promise.allSettled([broker.close(timers.deadline)]);

			refuseFailed([...windingDown, ...closing]);
		} finally {
			work.end();
			timers.cancel();
		}
	}

	private async run(
		mode: DeclarationMode,
		timers: ReservedTimers,
		signal: AbortSignal,
	): Promise<void> {
		const { broker, work, declarer, outageBuffer } = this.options;
		const rules = declarer.rulesToStart(mode);

		try {
			const outcome = await this.declared(rules, signal);

			await this.consume(outcome, rules, {
				cutoff: AbortSignal.any([signal, timers.cutoff]),
				deadline: timers.deadline,
			});
		} catch (failure) {
			if (work.stopped) throw failure;

			work.end();

			await outageBuffer.close(AbortSignal.abort());
			await throwAfterClosing(failure, broker, signal);
		}
	}

	private async declared(
		rules: DeclarationRules,
		signal: AbortSignal,
	): Promise<DeclarationOutcome> {
		const { broker, registrations, serverClock, worker } = this.options;

		try {
			await broker.connect(signal);

			const outcome = await untilAborted(
				rules.apply(registrations.declaration()),
				signal,
			);

			this.record(outcome);

			if (outcome.ready.size > 0) {
				await untilAborted(serverClock.sample(), signal);
			}

			return outcome;
		} catch (failure) {
			await worker.stop(AbortSignal.abort());

			throw failure;
		}
	}

	private record(outcome: DeclarationOutcome): void {
		const { drift, topics } = this.options;

		drift.add(outcome.drift);

		for (const ended of outcome.endedTopics) topics.forget(ended.topic);

		topics.govern(outcome.topicSettings);
	}

	private async consume(
		outcome: DeclarationOutcome,
		rules: DeclarationRules,
		signals: StartSignals,
	): Promise<void> {
		const { worker, upkeep, sweeper } = this.options;

		await worker.start(outcome, signals);

		upkeep.start(outcome.waiting, rules);
		sweeper.start();
	}

	private async windDown({
		cutoff,
		deadline,
	}: ReservedTimers): Promise<readonly PromiseSettledResult<void>[]> {
		const { worker, upkeep, sweeper } = this.options;
		const stopping = untilAborted(worker.stop(cutoff), deadline);

		upkeep.stop();
		sweeper.stop();

		const stopped = await Promise.allSettled([stopping]);
		const drained = await Promise.allSettled([
			upkeep.drained(deadline),
			sweeper.drained(deadline),
		]);

		return [...stopped, ...drained];
	}
}

function refuseFailed(results: readonly PromiseSettledResult<void>[]): void {
	const failures = Array.from(new Set(rejections(results).flatMap(eachOf)));
	if (failures.length > 1) throw new StopFailedError(failures);

	if (failures.length === 1) throw failures[0];
}

function eachOf(failure: unknown): readonly unknown[] {
	return failure instanceof StopFailedError ? failure.errors : [failure];
}
