import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { GuardedProbe } from "./guarded-probe";
import { TopologyEnd } from "./topology-end";
import { WorkerAttempt } from "./worker-attempt";
import { ConsumerEndPolicy, StartPlan, WorkerRun } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export class Worker {
	private readonly probe: GuardedProbe;
	private readonly run: WorkerRun;

	constructor(
		consumer: Consumer,
		private readonly codec: Codec,
		private readonly clock: Clock,
		private readonly random: Random,
		probe: Probe,
		onConsumerEnded?: ConsumerEndPolicy,
	) {
		this.probe = new GuardedProbe(probe);
		this.run = new WorkerRun(
			consumer,
			(sub, lease, msg, signal) =>
				new WorkerAttempt(
					sub,
					lease,
					msg,
					signal,
					this.codec,
					this.clock,
					this.probe,
					this.random,
				).process(),
			this.probe,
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

	governLeases(leases: ReadonlyMap<string, number>): void {
		this.run.governLeases(leases);
	}

	start(plan?: StartPlan, signal?: AbortSignal): Promise<void> {
		return this.run.start(plan, signal);
	}

	admit(sub: Subscription, leases: ReadonlyMap<string, number>): Promise<void> {
		return this.run.admit(sub, leases);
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
