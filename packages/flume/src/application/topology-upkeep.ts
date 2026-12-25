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
	SubscriptionRules,
} from "./declaration-wait";
import { DeclaredTopics } from "./declared-topics";
import { DriftRecord } from "./drift-record";
import { EntryReread } from "./entry-reread";
import { subscriptionSource } from "./entry-source";
import { GuardedProbe } from "./guarded-probe";
import { Registrations } from "./registrations";
import { ServerClock } from "./server-clock";
import { SubscriptionWait } from "./subscription-wait";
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

export class TopologyUpkeep {
	private readonly topicWait: DeclarationWait;
	private readonly positionWait: DeclarationWait;
	private readonly entryReread: EntryReread;

	constructor(private readonly options: TopologyUpkeepOptions) {
		const { clock, random, observer } = options;

		this.topicWait = this.wait({
			keeps: "topic-not-declared",
			delayMs: () => jitteredPeriodMs(random, DECLARATION_REREAD_PERIOD_MS),
		});
		this.positionWait = this.wait({
			keeps: "position-refused",
			delayMs: (rereads) => reconnectDelayMs(random, rereads),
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

	start(waits: readonly SubscriptionWait[], rules: SubscriptionRules): void {
		this.begin(waits, rules);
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

	private begin(
		waits: readonly SubscriptionWait[],
		rules: SubscriptionRules,
	): void {
		for (const wait of waits) this.options.worker.wait(wait);

		this.topicWait.start(waits, rules);
		this.positionWait.start(waits, rules);
	}

	private wait(
		cadence: Pick<DeclarationWaitOptions, "keeps" | "delayMs">,
	): DeclarationWait {
		const { clock, serverClock, worker, probe, drift } = this.options;
		return new DeclarationWait({
			...cadence,
			clock,
			handOff: (wait, rules) => this.begin([wait], rules),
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

		for (const subscription of registrations.subscriptionsAt(address)) {
			worker.end({ subscription, ending: { reason: "retired" } });
		}
	}

	private reportUnread({ address, source, cause }: UnreadEntry): void {
		const { worker, registrations, probe } = this.options;

		if (!refusedPermission(cause)) {
			probe.topologyRereadFailed(source, cause);
			return;
		}

		for (const subscription of registrations.subscriptionsAt(address)) {
			worker.refuse(subscription, cause);
		}
	}
}
