import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { PositionReading, PositionSource } from "./position-source";
import { TopicDeclarer } from "./topic-declarer";

export class UnownedTopicPositionSource implements PositionSource {
	constructor(
		private readonly topics: TopicDeclarer,
		private readonly positions: PositionSource,
	) {}

	provideForRecorded(subscription: Subscription): Promise<PositionReading> {
		return this.positions.provideForRecorded(subscription);
	}

	async provideForNew(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionReading> {
		await this.topics.createAhead(subscription);
		return this.positions.provideForNew(subscription, start);
	}
}
