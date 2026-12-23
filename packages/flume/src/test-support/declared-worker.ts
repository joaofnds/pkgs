import { Worker } from "../application/worker";
import { SubscriptionHealth } from "../application/worker-subscription";
import { Subscription } from "../index";
import { declaredSettings } from "./declared-settings";
import { unboundedStart } from "./unbounded-start";

/** A worker that starts as if each subscription it registered had been declared with the settings it was registered with. */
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
			{ waiting, ended: [], ...declaredSettings(...declared) },
			unboundedStart(),
		);
	}
}
