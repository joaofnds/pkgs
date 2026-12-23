import { Worker, WorkerOptions } from "../application/worker";
import { SubscriptionHealth } from "../application/worker-subscription";
import { Subscription } from "../index";
import { TopologyStore } from "../ports/topology-store";
import { declaredSettings } from "./declared-settings";
import { unboundedStart } from "./unbounded-start";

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

		for (const sub of declared) await this.topology.createPosition(sub, "new");

		await this.start(
			{
				ready: new Map(
					declared.map((sub) => [sub.key(), declaredSettings(sub)]),
				),
				ended: [],
			},
			unboundedStart(),
		);
	}
}
