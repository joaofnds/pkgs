import { DeliveryMode } from "./delivery-mode";
import { RetentionStrategy } from "./retention";
import { Subscription } from "./subscription";
import { TopicDeclaration } from "./topic-declaration";

export const TOPOLOGY_ENTRY_VERSION = 1;

export type TopologyEntrySettings =
	| { readonly strategy: RetentionStrategy; readonly maxAgeMs: number }
	| {
			readonly delivery: DeliveryMode;
			readonly leaseMs: number;
			readonly maxAttempts: number;
	  };

export class TopologyEntry {
	private constructor(
		readonly owner: string,
		readonly declaredAt: number,
		readonly settings: TopologyEntrySettings,
	) {
		if (!Number.isSafeInteger(declaredAt) || declaredAt < 0)
			throw new RangeError(
				`declaredAt must be a server time in whole milliseconds, got ${declaredAt}`,
			);
		Object.freeze(this);
	}

	static forTopic(
		declaration: TopicDeclaration,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry(declaration.owner, declaredAt, {
			strategy: declaration.retention.strategy,
			maxAgeMs: declaration.retention.maxAgeMs,
		});
	}

	static forSubscription(
		subscription: Subscription,
		declaredAt: number,
	): TopologyEntry {
		return new TopologyEntry(subscription.namespace, declaredAt, {
			delivery: subscription.delivery,
			leaseMs: subscription.leaseMs,
			maxAttempts: subscription.retry.maxAttempts,
		});
	}

	encode(): Uint8Array {
		return new TextEncoder().encode(
			JSON.stringify({
				version: TOPOLOGY_ENTRY_VERSION,
				owner: this.owner,
				declaredAt: this.declaredAt,
				state: "active",
				settings: this.settings,
			}),
		);
	}
}
