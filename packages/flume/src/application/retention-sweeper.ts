import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topic-entry";
import { InFlightWork } from "../mechanism/in-flight-work";
import { Random } from "../ports/random";
import {
	LostResource,
	SubscriptionBacklog,
	SubscriptionGaps,
} from "../ports/retention-sweep";
import { Loss, LossRecorder } from "./loss-recorder";
import { SweepTurns } from "./sweep-turns";
import { SweepTurn, TopicCleanup, TopicCleanupOptions } from "./topic-cleanup";

export interface RetentionSweeperOptions extends TopicCleanupOptions {
	readonly random: Random;
}

export class RetentionSweeper {
	private readonly turns = new Map<string, SweepTurns>();
	private readonly totals = new Map<string, readonly SubscriptionGaps[]>();
	private readonly backlogs = new Map<string, readonly SubscriptionBacklog[]>();
	private readonly inFlight = new InFlightWork();
	private readonly stopping = new AbortController();
	private readonly losses: LossRecorder;
	private readonly cleanup: TopicCleanup;
	private running = false;

	constructor(private readonly options: RetentionSweeperOptions) {
		this.losses = new LossRecorder(options);
		this.cleanup = new TopicCleanup({
			...options,
			failed: (topic, cause) => this.failed(topic, cause),
		});
	}

	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [name, retention] of retentions) {
			const governed = this.turns.get(name);

			if (governed === undefined) {
				this.add(new Topic(name), retention);
			} else {
				governed.govern(retention);
			}
		}
	}

	start(): void {
		this.running = true;

		for (const turns of this.turns.values()) this.run(turns);
	}

	stop(): void {
		this.running = false;
		this.stopping.abort();
	}

	drained(signal: AbortSignal): Promise<void> {
		return this.inFlight.drained(signal);
	}

	gaps(): readonly SubscriptionGaps[] {
		return Array.from(this.totals.values()).flat();
	}

	backlog(): readonly SubscriptionBacklog[] {
		return Array.from(this.backlogs.values()).flat();
	}

	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inFlight.track(this.recordLoss({ subscription, resource }));
	}

	private add(topic: Topic, retention: TopicSettings): void {
		const { clock, random } = this.options;
		const turns = new SweepTurns({
			topic,
			retention,
			clock,
			random,
			stopping: this.stopping.signal,
			sweep: (turn) => this.sweep(turn),
		});

		this.turns.set(topic.name, turns);

		if (this.running) this.run(turns);
	}

	private run(turns: SweepTurns): void {
		void this.inFlight.track(this.refreshCounts(turns.topic));
		void this.inFlight.track(turns.run());
	}

	private async recordLoss(loss: Loss): Promise<void> {
		const landed = await this.losses.record(loss);

		if (landed) await this.refreshCounts(loss.subscription.topic);
	}

	private async refreshCounts(topic: Topic): Promise<void> {
		const { store } = this.options;

		await this.reporting(topic, async () => {
			this.totals.set(topic.name, await store.gaps(topic));
		});

		await this.reporting(topic, async () => {
			this.backlogs.set(topic.name, await store.backlog(topic));
		});
	}

	private async sweep(turn: SweepTurn): Promise<void> {
		const { topic } = turn;

		await this.losses.recordPending(topic);

		await this.reporting(topic, () => this.cleanup.clean(turn));

		await this.refreshCounts(topic);
	}

	private async reporting(
		topic: Topic,
		step: () => Promise<void>,
	): Promise<void> {
		try {
			await step();
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	private failed(topic: Topic, cause: unknown): void {
		if (!this.stopping.signal.aborted) this.options.failed(topic, cause);
	}
}
