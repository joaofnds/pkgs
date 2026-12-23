import { Subscription } from "../domain/subscription";
import { reconnectDelayMs } from "../mechanism/reconnect-delay";
import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/topology-read-refused-error";
import { DeclarationMode } from "./declaration-mode";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { DeclarationWait, DeclarationWaitOptions } from "./declaration-wait";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { DriftRecord } from "./drift-record";
import { EntryReread } from "./entry-reread";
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
	readonly declarer: Declarer;
	readonly observer: TopologyObserver;
	readonly registrations: Registrations;
	readonly topics: DeclaredTopics;
	readonly worker: Worker;
	readonly drift: DriftRecord;
}

interface WaitingSubscriptions {
	readonly undeclared: readonly Subscription[];
	readonly refusedPosition: readonly Subscription[];
}

/** Keeps a started instance in step with the record: admits its waiting subscriptions once they can read, and applies what each reread of the entries finds. */
export class TopologyUpkeep {
	private readonly declarationWait: DeclarationWait;
	private readonly positionWait: DeclarationWait;
	private readonly entryReread: EntryReread;

	constructor(private readonly options: TopologyUpkeepOptions) {
		const { clock, random, serverClock, probe, observer } = options;

		this.declarationWait = this.wait({
			keeps: "declaration",
			handOff: (subscription, mode) =>
				this.positionWait.start([subscription], mode),
			delayMs: () => DECLARATION_REREAD_PERIOD_MS,
		});
		this.positionWait = this.wait({
			keeps: "position",
			handOff: (subscription, mode) =>
				this.declarationWait.start([subscription], mode),
			delayMs: (failedSettles) => reconnectDelayMs(random, failedSettles),
		});
		this.entryReread = new EntryReread({
			clock,
			serverClock,
			observer,
			declaration: () => options.registrations.declaration(),
			emitted: () => options.topics.topics(),
			read: (observation) => this.apply(observation),
			failed: (cause) => probe.topologyRereadFailed({}, cause),
		});
	}

	start(waiting: WaitingSubscriptions, mode: DeclarationMode): void {
		this.declarationWait.start(waiting.undeclared, mode);
		this.positionWait.start(waiting.refusedPosition, mode);
		this.entryReread.start();
	}

	stop(): void {
		this.declarationWait.stop();
		this.positionWait.stop();
		this.entryReread.stop();
	}

	async drained(signal: AbortSignal): Promise<void> {
		await Promise.all([
			this.declarationWait.drained(signal),
			this.positionWait.drained(signal),
		]);
	}

	private wait(
		cadence: Pick<DeclarationWaitOptions, "keeps" | "handOff" | "delayMs">,
	): DeclarationWait {
		const { clock, declarer, worker, probe, drift } = this.options;

		return new DeclarationWait({
			...cadence,
			clock,
			declarer,
			waits: (subscription) => worker.waits(subscription),
			admit: (subscription, { terms, retentions }) =>
				worker.admit(subscription, terms, retentions),
			end: (end) => worker.end(end),
			refuse: (subscription, cause) => worker.refuse(subscription, cause),
			failed: (subscription, cause) =>
				probe.topologyRereadFailed(
					{
						topic: subscription.topic.name,
						namespace: subscription.namespace,
						subscription: subscription.name,
					},
					cause,
				),
			drifted: (observed) => drift.add(observed),
		});
	}

	private apply({
		drift,
		unread,
		retired,
		terms,
		retentions,
	}: TopologyObservation): void {
		const { worker, topics, registrations } = this.options;

		worker.governTerms(terms);
		worker.governRetentions(retentions);
		topics.govern(retentions);
		this.options.drift.replace(
			drift,
			unread.map(({ source }) => source),
		);

		for (const address of retired)
			for (const subscription of registrations.subscriptionsAt(address))
				worker.end({ subscription, reason: "retired" });

		for (const entry of unread) this.reportUnread(entry);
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
