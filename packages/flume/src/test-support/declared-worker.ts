import { Subscription, TopicDeclaration } from "../adapter";
import { Worker, WorkerOptions } from "../application/worker";
import { SubscriptionHealth } from "../application/worker-subscription";
import { Retention } from "../index";
import { TopologyStore } from "../ports/topology-store";
import { declaredSettings } from "./declared-settings";
import { unboundedStart } from "./unbounded-start";
import { waitingForTopic } from "./waiting-for-topic";

export class DeclaredWorker extends Worker {
	private readonly registered: Subscription[] = [];

	constructor(
		options: WorkerOptions,
		private readonly topology: TopologyStore,
	) {
		super(options);
	}

	override register(sub: Subscription): SubscriptionHealth {
		const health = super.register(sub);

		this.registered.push(sub);

		return health;
	}

	async startDeclared(...waiting: readonly Subscription[]): Promise<void> {
		const declared = this.registered.filter((sub) => !waiting.includes(sub));

		for (const sub of declared) await this.declare(sub);

		await this.start(
			{
				ready: new Map(
					declared.map((sub) => [sub.key(), declaredSettings(sub)]),
				),
				ended: [],
			},
			unboundedStart(),
		);

		for (const sub of waiting) this.wait(waitingForTopic(sub));
	}

	private async declare(sub: Subscription): Promise<void> {
		await this.topology.createTopic(
			new TopicDeclaration({
				topic: sub.topic,
				owner: sub.namespace,
				retention: Retention.DEFAULT,
			}),
		);
		await this.topology.createPosition(sub, "new");
	}
}
