import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicDeclaration } from "../domain/topic-declaration";
import { FlumeInstance } from "../ports/flume-instance";
import { BrokerSetting } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class RacedTopologyStore extends FakeTopologyStore {
	private topicSettings: readonly BrokerSetting[] = [];
	private positionSettings: readonly BrokerSetting[] = [];

	constructor(
		private readonly fakeServer: FakeServer,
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

	override async createTopic(declaration: TopicDeclaration): Promise<void> {
		this.fakeServer.seedTopic(declaration.topic, this.topicSettings);
		await super.createTopic(declaration);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		this.fakeServer.seedPosition(
			subscription,
			this.positionSettings,
			this.racer.id,
		);
		await super.createPosition(subscription, start);
	}
}
