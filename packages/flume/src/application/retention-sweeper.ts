import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { CancelTimer, Clock } from "../ports/clock";
import { Random } from "../ports/random";
import {
	RetentionSweep,
	SubscriptionGaps,
	SweptGap,
} from "../ports/retention-sweep";
import { ServerClock } from "./server-clock";

const LONGEST_SWEEP_PERIOD_MS = 60_000;
const SWEEPS_PER_AGE = 10;
const SHORTEST_PERIOD_SHARE = 0.8;

export interface RetentionSweeperOptions {
	readonly store: RetentionSweep;
	readonly clock: Clock;
	readonly random: Random;
	readonly serverClock: ServerClock;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
}

/** Sweeps each topic the instance uses once a period, drawn per sweep so instances drift apart. */
export class RetentionSweeper {
	private readonly topics = new Map<string, Topic>();
	private readonly retentions = new Map<string, TopicSettings>();
	private readonly turns = new Map<string, CancelTimer>();
	private readonly totals = new Map<string, readonly SubscriptionGaps[]>();
	private running = false;
	private readonly stopping = new AbortController();

	constructor(private readonly options: RetentionSweeperOptions) {}

	track(topic: Topic): void {
		this.topics.set(topic.key(), topic);
		this.schedule(topic.key());
	}

	/** Takes each topic's retention as its record entry holds it. */
	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [key, retention] of retentions) {
			this.retentions.set(key, retention);
			this.schedule(key);
		}
	}

	start(): void {
		this.running = true;
		for (const key of this.topics.keys()) this.schedule(key);
	}

	stop(): void {
		this.running = false;
		this.stopping.abort();
		for (const cancel of this.turns.values()) cancel();
		this.turns.clear();
	}

	gaps(): readonly SubscriptionGaps[] {
		return [...this.totals.values()].flat();
	}

	private schedule(key: string): void {
		const retention = this.retentions.get(key);
		if (!this.running || this.turns.has(key) || !this.topics.has(key)) return;
		if (retention === undefined) return;

		const share =
			SHORTEST_PERIOD_SHARE +
			(1 - SHORTEST_PERIOD_SHARE) * this.options.random.fraction();
		const delayMs = Math.ceil(sweepPeriodMs(retention) * share);
		this.turns.set(
			key,
			this.options.clock.after(delayMs, () => {
				void this.turn(key);
			}),
		);
	}

	private async turn(key: string): Promise<void> {
		const topic = this.topics.get(key);
		const retention = this.retentions.get(key);
		if (topic === undefined || retention === undefined) return;

		const periodMs = sweepPeriodMs(retention);
		const period = new AbortController();
		const cancel = this.options.clock.after(periodMs, () => period.abort());
		try {
			await this.sweep(
				topic,
				retention,
				periodMs,
				AbortSignal.any([period.signal, this.stopping.signal]),
			);
		} finally {
			cancel();
		}

		this.turns.delete(key);
		this.schedule(key);
	}

	private async sweep(
		topic: Topic,
		{ strategy, maxAgeMs }: TopicSettings,
		periodMs: number,
		signal: AbortSignal,
	): Promise<void> {
		const { store, serverClock, counted } = this.options;
		try {
			await serverClock.sample();
			await store.sweep({
				topic,
				strategy,
				cutoffMs: serverClock.nowMs() - maxAgeMs,
				periodMs,
				signal,
				counted,
			});
		} catch (cause) {
			this.failed(topic, cause);
		}

		try {
			this.totals.set(topic.key(), await store.gaps(topic));
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	private failed(topic: Topic, cause: unknown): void {
		if (!this.stopping.signal.aborted) this.options.failed(topic, cause);
	}
}

function sweepPeriodMs({ maxAgeMs }: TopicSettings): number {
	return Math.ceil(
		Math.min(LONGEST_SWEEP_PERIOD_MS, maxAgeMs / SWEEPS_PER_AGE),
	);
}
