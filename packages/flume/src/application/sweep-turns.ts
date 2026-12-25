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
	readonly settings: TopicSettings;
	readonly clock: Clock;
	readonly random: Random;
	readonly stopping: AbortSignal;
	readonly sweep: (turn: SweepTurn) => Promise<void>;
}

export class SweepTurns {
	private settings: TopicSettings;

	constructor(private readonly options: SweepTurnsOptions) {
		this.settings = options.settings;
	}

	get topic(): Topic {
		return this.options.topic;
	}

	govern(settings: TopicSettings): void {
		this.settings = settings;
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
		return sweepPeriodMs(this.settings.maxAgeMs);
	}

	private async turn(): Promise<void> {
		const { settings, periodMs } = this;
		const { topic, clock, stopping, sweep } = this.options;
		const period = new AbortController();
		const cancelPeriod = clock.after(periodMs, () => period.abort());

		try {
			await sweep({
				topic,
				settings,
				periodMs,
				signal: AbortSignal.any([period.signal, stopping]),
			});
		} finally {
			cancelPeriod();
		}
	}
}
