import { SubscriptionAddress } from "../domain/subscription-address";
import { sweepPeriodMs } from "../domain/sweep-period";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { InFlightWork } from "../mechanism/in-flight-work";
import { CancelTimer } from "../ports/clock";
import { Random } from "../ports/random";
import {
	LostResource,
	SHORTEST_SWEEP_SHARE,
	SubscriptionBacklog,
	SubscriptionGaps,
} from "../ports/retention-sweep";
import { Loss, LossRecorder } from "./loss-recorder";
import { SweepTurn, TopicCleanup, TopicCleanupOptions } from "./topic-cleanup";

export interface RetentionSweeperOptions extends TopicCleanupOptions {
	readonly random: Random;
}

/** Sweeps each topic the instance uses once a period, drawn per sweep so instances drift apart. */
export class RetentionSweeper {
	private readonly topics = new Map<string, Topic>();
	private readonly retentions = new Map<string, TopicSettings>();
	private readonly turns = new Map<string, CancelTimer>();
	private readonly totals = new Map<string, readonly SubscriptionGaps[]>();
	private readonly backlogs = new Map<string, readonly SubscriptionBacklog[]>();
	private readonly inFlight = new InFlightWork();
	private readonly stopping = new AbortController();
	private readonly losses: LossRecorder;
	private readonly cleanup: TopicCleanup;
	private running = false;

	constructor(private readonly options: RetentionSweeperOptions) {
		const reporting = {
			...options,
			failed: (topic: Topic, cause: unknown) => this.failed(topic, cause),
		};

		this.losses = new LossRecorder(reporting);
		this.cleanup = new TopicCleanup(reporting);
	}

	track(topic: Topic): void {
		this.topics.set(topic.key(), topic);
		this.begin(topic.key());
	}

	/** Takes each topic's retention as its record entry holds it. */
	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [key, retention] of retentions) {
			this.retentions.set(key, retention);
			this.begin(key);
		}
	}

	start(): void {
		this.running = true;
		for (const key of this.topics.keys()) this.begin(key);
	}

	stop(): void {
		this.running = false;
		this.stopping.abort();
		for (const cancel of this.turns.values()) cancel();
		this.turns.clear();
	}

	drained(signal: AbortSignal): Promise<void> {
		return this.inFlight.drained(signal);
	}

	gaps(): readonly SubscriptionGaps[] {
		return [...this.totals.values()].flat();
	}

	backlog(): readonly SubscriptionBacklog[] {
		return [...this.backlogs.values()].flat();
	}

	/** Records what a subscription lost with a resource deleted outside flume as a count of unknown size, and reports it once it lands. A record that fails is made again at the topic's next turn. */
	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inFlight.track(this.recordLoss({ subscription, resource }));
	}

	private async recordLoss(loss: Loss): Promise<void> {
		const landed = await this.losses.record(loss);

		if (landed) await this.readTotals(loss.subscription.topic);
	}

	private async readTotals(topic: Topic): Promise<void> {
		try {
			this.totals.set(topic.key(), await this.options.store.gaps(topic));
			this.backlogs.set(topic.key(), await this.options.store.backlog(topic));
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	/** Starts a topic's turns once the sweeper runs and knows both the topic and its retention, and reads the totals the broker already holds rather than show none until the first turn. */
	private begin(key: string): void {
		const topic = this.topics.get(key);

		if (!this.running || this.turns.has(key)) return;

		if (topic === undefined || !this.retentions.has(key)) return;

		this.schedule(key);
		void this.inFlight.track(this.readTotals(topic));
	}

	private schedule(key: string): void {
		const retention = this.retentions.get(key);
		if (!this.running || retention === undefined) return;

		const share =
			SHORTEST_SWEEP_SHARE +
			(1 - SHORTEST_SWEEP_SHARE) * this.options.random.fraction();
		const delayMs = sweepPeriodMs(retention.maxAgeMs) * share;

		this.turns.set(
			key,
			this.options.clock.after(delayMs, () => {
				void this.inFlight.track(this.turn(key));
			}),
		);
	}

	private async turn(key: string): Promise<void> {
		const topic = this.topics.get(key);
		const retention = this.retentions.get(key);
		if (topic === undefined || retention === undefined) return;

		const periodMs = sweepPeriodMs(retention.maxAgeMs);
		const period = new AbortController();
		const cancel = this.options.clock.after(periodMs, () => period.abort());

		try {
			await this.sweep({
				topic,
				retention,
				periodMs,
				signal: AbortSignal.any([period.signal, this.stopping.signal]),
			});
		} finally {
			cancel();
		}

		this.turns.delete(key);
		this.schedule(key);
	}

	private async sweep(turn: SweepTurn): Promise<void> {
		const { topic } = turn;

		await this.losses.recordPending(topic);
		try {
			await this.cleanup.clean(turn);
		} catch (cause) {
			this.failed(topic, cause);
		}

		await this.readTotals(topic);
	}

	private failed(topic: Topic, cause: unknown): void {
		if (!this.stopping.signal.aborted) this.options.failed(topic, cause);
	}
}
