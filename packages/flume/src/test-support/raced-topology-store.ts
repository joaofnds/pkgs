import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicDeclaration } from "../domain/topic-declaration";
import { FlumeInstance } from "../ports/flume-instance";
import {
	BrokerSetting,
	PresentPosition,
	PresentTopic,
} from "../ports/topology-store";
import { FakeServerState } from "../testing/fake-server-state";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class RacedTopologyStore extends FakeTopologyStore {
	private topicSettings: readonly BrokerSetting[] = [];
	private positionSettings: readonly BrokerSetting[] = [];

	constructor(
		private readonly fakeServer: FakeServerState,
		private readonly racer: FlumeInstance,
	) {
		super(fakeServer, racer);
	}

	loseTopicCreatesTo(settings: readonly BrokerSetting[]): void {
		this.topicSettings = settings;
	}

	losePositionCreatesTo(settings: readonly BrokerSetting[]): void {
		this.positionSettings = settings;
	}

	override createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		this.fakeServer.seedTopic(declaration.topic, this.topicSettings);
		return super.createTopic(declaration);
	}

	override createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		this.fakeServer.seedPosition(
			subscription,
			this.positionSettings,
			this.racer.id,
		);
		return super.createPosition(subscription, start);
	}
}
