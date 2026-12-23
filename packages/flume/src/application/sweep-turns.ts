import { sweepPeriodMs } from "../domain/sweep-period";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topic-entry";
import { jitteredPeriodMs } from "../mechanism/jittered-period";
import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { SweepTurn } from "./topic-cleanup";

export interface SweepTurnsOptions {
	readonly topic: Topic;
	readonly retention: TopicSettings;
	readonly clock: Clock;
	readonly random: Random;
	readonly stopping: AbortSignal;
	readonly sweep: (turn: SweepTurn) => Promise<void>;
}

export class SweepTurns {
	private retention: TopicSettings;

	constructor(private readonly options: SweepTurnsOptions) {
		this.retention = options.retention;
	}

	get topic(): Topic {
		return this.options.topic;
	}

	govern(retention: TopicSettings): void {
		this.retention = retention;
	}

	async run(): Promise<void> {
		const { clock, random, stopping } = this.options;

		while (!stopping.aborted) {
			await pause(jitteredPeriodMs(random, this.periodMs), {
				clock,
				signals: [stopping],
			});

			if (!stopping.aborted) await this.turn();
		}
	}

	private get periodMs(): number {
		return sweepPeriodMs(this.retention.maxAgeMs);
	}

	private async turn(): Promise<void> {
		const { retention, periodMs } = this;
		const { topic, clock, stopping, sweep } = this.options;
		const period = new AbortController();
		const cancelPeriod = clock.after(periodMs, () => period.abort());

		try {
			await sweep({
				topic,
				retention,
				periodMs,
				signal: AbortSignal.any([period.signal, stopping]),
			});
		} finally {
			cancelPeriod();
		}
	}
}
