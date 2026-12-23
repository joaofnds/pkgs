import { Subscription } from "../domain/subscription";
import { jitteredPeriodMs } from "../mechanism/jittered-period";
import { reconnectDelayMs } from "../mechanism/reconnect-delay";
import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/refused-permission";
import { TopologyEntryAddress } from "../ports/topology-store";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import {
	DeclarationWait,
	DeclarationWaitOptions,
	SubscriptionSettler,
} from "./declaration-wait";
import { DeclaredTopics } from "./declared-topics";
import { DriftRecord } from "./drift-record";
import { EntryReread } from "./entry-reread";
import { subscriptionSource } from "./entry-source";
import { GuardedProbe } from "./guarded-probe";
import { Registrations } from "./registrations";
import { ServerClock } from "./server-clock";
import { TopologyObservation, UnreadEntry } from "./topology-observation";
import { TopologyObserver } from "./topology-observer";
import { Worker } from "./worker";

export interface TopologyUpkeepOptions {
	readonly clock: Clock;
	readonly random: Random;
	readonly serverClock: ServerClock;
	readonly probe: GuardedProbe;
	readonly observer: TopologyObserver;
	readonly registrations: Registrations;
	readonly topics: DeclaredTopics;
	readonly worker: Worker;
	readonly drift: DriftRecord;
}

interface WaitingSubscriptions {
	readonly undeclaredTopic: readonly Subscription[];
	readonly refusedPosition: readonly Subscription[];
}

export class TopologyUpkeep {
	private readonly topicWait: DeclarationWait;
	private readonly positionWait: DeclarationWait;
	private readonly entryReread: EntryReread;

	constructor(private readonly options: TopologyUpkeepOptions) {
		const { clock, random, observer } = options;

		this.topicWait = this.wait({
			keeps: "waiting",
			handOff: (subscription, settler) =>
				this.positionWait.start([subscription], settler),
			delayMs: () => jitteredPeriodMs(random, DECLARATION_REREAD_PERIOD_MS),
		});
		this.positionWait = this.wait({
			keeps: "position-refused",
			handOff: (subscription, settler) =>
				this.topicWait.start([subscription], settler),
			delayMs: (failedSettles) => reconnectDelayMs(random, failedSettles),
		});
		this.entryReread = new EntryReread({
			clock,
			random,
			observer,
			declaration: () => options.registrations.declaration(),
			emitted: () => options.topics.topics(),
			read: (observation) => this.apply(observation),
		});
	}

	start(waiting: WaitingSubscriptions, settler: SubscriptionSettler): void {
		this.topicWait.start(waiting.undeclaredTopic, settler);
		this.positionWait.start(waiting.refusedPosition, settler);
		this.entryReread.start();
	}

	stop(): void {
		this.topicWait.stop();
		this.positionWait.stop();
		this.entryReread.stop();
	}

	async drained(signal: AbortSignal): Promise<void> {
		await Promise.all([
			this.topicWait.drained(signal),
			this.positionWait.drained(signal),
		]);
	}

	private wait(
		cadence: Pick<DeclarationWaitOptions, "keeps" | "handOff" | "delayMs">,
	): DeclarationWait {
		const { clock, serverClock, worker, probe, drift } = this.options;

		return new DeclarationWait({
			...cadence,
			clock,
			waits: (subscription) => worker.waits(subscription),
			admit: async (subscription, settings) => {
				await serverClock.sample();
				await worker.admit(subscription, settings);
			},
			end: (end) => worker.end(end),
			refuse: (subscription, cause) => worker.refuse(subscription, cause),
			failed: (subscription, cause) =>
				probe.topologyRereadFailed(subscriptionSource(subscription), cause),
			drifted: (observed) => drift.add(observed),
		});
	}

	private apply(observation: TopologyObservation): void {
		const { worker, topics } = this.options;
		const { drift, unread, retired, retentions } = observation;

		worker.govern(observation);
		topics.govern(retentions);

		this.options.drift.replace(
			drift,
			unread.map(({ source }) => source),
		);

		for (const address of retired) this.endRetired(address);

		for (const entry of unread) this.reportUnread(entry);
	}

	private endRetired(address: TopologyEntryAddress): void {
		const { worker, topics, registrations } = this.options;

		if (address.kind === "topic") topics.forget(address.topic);

		for (const subscription of registrations.subscriptionsAt(address))
			worker.end({ subscription, reason: "retired" });
	}

	private reportUnread({ address, source, cause }: UnreadEntry): void {
		const { worker, registrations, probe } = this.options;

		if (!refusedPermission(cause)) {
			probe.topologyRereadFailed(source, cause);
			return;
		}

		for (const subscription of registrations.subscriptionsAt(address))
			worker.refuse(subscription, cause);
	}
}
