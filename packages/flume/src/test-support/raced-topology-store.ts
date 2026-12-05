import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Clock } from "../ports/clock";
import { BrokerSetting } from "../ports/topology-store";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";

export class RacedTopologyStore extends FakeTopologyStore {
	private topicSettings: readonly BrokerSetting[] = [];
	private positionSettings: readonly BrokerSetting[] = [];

	constructor(
		private readonly fakeServer: FakeServer,
		clock: Clock,
	) {
		super(fakeServer, clock, UNGUARDED);
	}

	loseTopicCreatesTo(settings: readonly BrokerSetting[]): void {
		this.topicSettings = settings;
	}

	losePositionCreatesTo(settings: readonly BrokerSetting[]): void {
		this.positionSettings = settings;
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		this.fakeServer.seedTopic(declaration.topic, this.topicSettings);
		await super.createTopic(declaration);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		this.fakeServer.seedPosition(subscription, this.positionSettings);
		await super.createPosition(subscription, start);
	}
}
