import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import {
	LostResource,
	ParkedExpiry,
	RetentionSweep,
	SweptGap,
} from "../ports/retention-sweep";

export interface Loss {
	readonly subscription: SubscriptionAddress;
	readonly resource: LostResource;
}

export interface LossRecorderOptions {
	readonly store: Pick<RetentionSweep, "lost">;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
	readonly expired: (expiry: ParkedExpiry) => void;
}

export class LossRecorder {
	private readonly unrecorded = new Map<string, Loss[]>();

	constructor(private readonly options: LossRecorderOptions) {}

	async record(loss: Loss): Promise<boolean> {
		const { topic } = loss.subscription;

		try {
			await this.options.store.lost(loss.subscription, loss.resource);
		} catch (cause) {
			this.pending(topic).push(loss);
			this.options.failed(topic, cause);

			return false;
		}

		this.report(loss);

		return true;
	}

	async recordPending(topic: Topic): Promise<void> {
		const pending = this.pending(topic);

		for (const loss of [...pending]) {
			try {
				await this.options.store.lost(loss.subscription, loss.resource);
			} catch (cause) {
				this.options.failed(topic, cause);

				return;
			}

			pending.splice(pending.indexOf(loss), 1);
			this.report(loss);
		}
	}

	private pending(topic: Topic): Loss[] {
		const pending = this.unrecorded.get(topic.key()) ?? [];

		this.unrecorded.set(topic.key(), pending);

		return pending;
	}

	private report({ subscription, resource }: Loss): void {
		if (resource === "parking")
			this.options.expired({ subscription, count: 1, bound: "unknown" });
		else
			this.options.counted({
				subscription,
				cause: "unknown",
				count: 1,
				bound: "unknown",
			});
	}
}
