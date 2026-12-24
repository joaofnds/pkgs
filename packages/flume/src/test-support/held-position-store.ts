import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { PresentPosition } from "../ports/topology-store";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class HeldPositionStore extends FakeTopologyStore {
	private held = Promise.resolve();

	holdCreates(): () => void {
		const released = Promise.withResolvers<void>();

		this.held = released.promise;

		return () => released.resolve();
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		await this.held;

		return super.createPosition(subscription, start);
	}
}
