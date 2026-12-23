import { Worker } from "../application/worker";
import { SubscriptionHealth } from "../application/worker-subscription";
import { Subscription } from "../index";
import { declaredSettings } from "./declared-settings";
import { unboundedStart } from "./unbounded-start";

export class DeclaredWorker extends Worker {
	private readonly registered: Subscription[] = [];

	override register(sub: Subscription): SubscriptionHealth {
		const health = super.register(sub);

		this.registered.push(sub);

		return health;
	}

	startDeclared(...waiting: readonly Subscription[]): Promise<void> {
		const declared = this.registered.filter((sub) => !waiting.includes(sub));

		return this.start(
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
