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
	readonly store: Pick<RetentionSweep, "recordLoss">;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
	readonly expired: (expiry: ParkedExpiry) => void;
}

export class LossRecorder {
	private readonly unrecorded = new Map<string, readonly Loss[]>();

	constructor(private readonly options: LossRecorderOptions) {}

	async record(loss: Loss): Promise<boolean> {
		try {
			await this.options.store.recordLoss(loss.subscription, loss.resource);
		} catch (cause) {
			this.unrecorded.set(loss.subscription.topic.name, [
				...this.pending(loss.subscription.topic),
				loss,
			]);

			this.options.failed(loss.subscription.topic, cause);

			return false;
		}

		this.report(loss);

		return true;
	}

	async recordPending(topic: Topic): Promise<void> {
		for (const loss of this.pending(topic)) {
			try {
				await this.options.store.recordLoss(loss.subscription, loss.resource);
			} catch (cause) {
				this.options.failed(topic, cause);
				return;
			}

			this.unrecorded.set(
				topic.name,
				this.pending(topic).filter((pending) => pending !== loss),
			);

			this.report(loss);
		}
	}

	private pending(topic: Topic): readonly Loss[] {
		const losses = this.unrecorded.get(topic.name);
		if (losses === undefined) return [];

		return losses;
	}

	private report({ subscription, resource }: Loss): void {
		if (resource === "parking") {
			this.options.expired({ subscription, count: 1, bound: "unknown" });
		} else {
			this.options.counted({
				subscription,
				cause: "unknown",
				count: 1,
				bound: "unknown",
			});
		}
	}
}
