import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { TopicSettings } from "../domain/topology-entry";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { LostResource } from "../ports/retention-sweep";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { SubscriptionTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { ServerClock } from "./server-clock";
import { TopicRetention } from "./topic-retention";
import { TopologyEnd } from "./topology-end";
import { WorkerAttempt } from "./worker-attempt";
import { ConsumerEndPolicy, StartPlan, WorkerRun } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export class Worker {
	private readonly probe: GuardedProbe;
	private readonly run: WorkerRun;
	private readonly retention: TopicRetention;

	constructor(
		consumer: Consumer,
		private readonly codec: Codec,
		private readonly clock: Clock,
		serverClock: ServerClock,
		private readonly random: Random,
		probe: Probe,
		lost: (sub: Subscription, resource: LostResource) => void,
		onConsumerEnded?: ConsumerEndPolicy,
	) {
		this.probe = new GuardedProbe(probe);
		this.retention = new TopicRetention(serverClock);
		this.run = new WorkerRun(
			consumer,
			(sub, terms, msg, signal, dropped) =>
				new WorkerAttempt(
					sub,
					terms,
					msg,
					signal,
					dropped,
					this.codec,
					this.clock,
					this.probe,
					this.random,
					this.retention,
				).process(),
			this.probe,
			lost,
			onConsumerEnded,
		);
	}

	status() {
		return this.run.status();
	}

	get ended() {
		return this.run.ended;
	}

	register(sub: Subscription): SubscriptionHealth {
		return this.run.register(sub);
	}

	governTerms(terms: ReadonlyMap<string, SubscriptionTerms>): void {
		this.run.governTerms(terms);
	}

	governRetentions(retentions: ReadonlyMap<string, TopicSettings>): void {
		this.retention.govern(retentions);
	}

	start(plan?: StartPlan, signal?: AbortSignal): Promise<void> {
		if (plan) this.retention.govern(plan.retentions);

		return this.run.start(plan, signal);
	}

	admit(
		sub: Subscription,
		terms: ReadonlyMap<string, SubscriptionTerms>,
		retentions: ReadonlyMap<string, TopicSettings>,
	): Promise<void> {
		this.retention.govern(retentions);

		return this.run.admit(sub, { terms, retentions });
	}

	end(end: TopologyEnd): void {
		this.run.end(end);
	}

	refuse(
		sub: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	): void {
		this.run.refuse(sub, cause);
	}

	stop(): Promise<void> {
		return this.run.stop();
	}
}
