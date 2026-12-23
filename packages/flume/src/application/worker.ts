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
import { AttemptServices } from "./attempt-services";
import { SubscriptionTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { ServerClock } from "./server-clock";
import { TopicRetention } from "./topic-retention";
import { TopologyEnd } from "./topology-end";
import { WorkerAttempt } from "./worker-attempt";
import { StartPlan, StartSignals, WorkerRun } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export interface WorkerOptions {
	readonly consumer: Consumer;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly random: Random;
	readonly probe: Probe;
	readonly lost: (sub: Subscription, resource: LostResource) => void;
}

export class Worker {
	private readonly probe: GuardedProbe;
	private readonly run: WorkerRun;
	private readonly retention: TopicRetention;

	constructor({
		consumer,
		codec,
		clock,
		serverClock,
		random,
		probe,
		lost,
	}: WorkerOptions) {
		this.probe = new GuardedProbe(probe);
		this.retention = new TopicRetention(serverClock);
		const services: AttemptServices = {
			codec,
			clock,
			probe: this.probe,
			random,
			retention: this.retention,
		};

		this.run = new WorkerRun(
			consumer,
			(delivery) => new WorkerAttempt(delivery, services).process(),
			this.probe,
			lost,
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

	start(plan?: StartPlan, signals?: StartSignals): Promise<void> {
		if (plan) this.retention.govern(plan.retentions);

		return this.run.start(plan, signals);
	}

	admit(
		sub: Subscription,
		terms: ReadonlyMap<string, SubscriptionTerms>,
		retentions: ReadonlyMap<string, TopicSettings>,
	): Promise<void> {
		this.retention.govern(retentions);

		return this.run.admit(sub, { terms, retentions });
	}

	waits(sub: Subscription): boolean {
		return this.run.waits(sub);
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

	stop(cutoff: AbortSignal): Promise<void> {
		return this.run.stop(cutoff);
	}
}
