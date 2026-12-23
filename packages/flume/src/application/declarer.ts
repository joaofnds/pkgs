import { DeliveryMode } from "../domain/delivery-mode";
import { Declaration } from "../ports/declaration";
import { TopologyStore } from "../ports/topology-store";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { NOT_DECLARED, WAITING } from "./declaration-settlement";
import { DeclarationSettler } from "./declaration-settler";
import { InstancePositionSource } from "./instance-position-source";
import { Recreation } from "./recreation";
import { SharedPositionSource } from "./shared-position-source";
import { SubscriptionDeclarer } from "./subscription-declarer";
import { TopicDeclarer } from "./topic-declarer";
import { TopologyRecord } from "./topology-record";
import { UnreadPositionSource } from "./unread-position-source";

export class Declarer {
	private readonly record: TopologyRecord;
	private readonly topics: TopicDeclarer;
	private readonly starting: SubscriptionDeclarer;
	private readonly deploying: SubscriptionDeclarer;

	constructor(store: TopologyStore) {
		const shared = new SharedPositionSource(store);

		this.record = new TopologyRecord(store);
		this.topics = new TopicDeclarer(store, this.record);
		this.starting = new SubscriptionDeclarer(this.record, {
			[DeliveryMode.Competing]: shared,
			[DeliveryMode.Broadcast]: new InstancePositionSource(store),
		});
		this.deploying = new SubscriptionDeclarer(this.record, {
			[DeliveryMode.Competing]: shared,
			[DeliveryMode.Broadcast]: new UnreadPositionSource(),
		});
	}

	declare(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settlerToDeclare().settle(declaration);
	}

	async recreate(
		declaration: Declaration,
		{ topics, subscriptions }: Recreation,
	): Promise<DeclarationOutcome> {
		for (const topic of topics) await this.topics.requireRecreatable(topic);

		return new DeclarationSettler(this.record, {
			topic: (topic) =>
				topics.includes(topic)
					? this.topics.recreate(topic)
					: this.topics.declare(topic),
			position: (subscription, topic) =>
				subscriptions.includes(subscription)
					? this.deploying.recreate(subscription, topic)
					: this.deploying.declare(subscription, topic),
			undeclaredTopic: WAITING,
		}).settle(declaration);
	}

	settlerToDeclare(): DeclarationSettler {
		return this.settlerCreatingWith(this.deploying);
	}

	settlerToStart(mode: DeclarationMode): DeclarationSettler {
		if (mode === "verify")
			return new DeclarationSettler(this.record, {
				topic: (topic) => this.topics.verify(topic),
				position: (subscription) => this.starting.verify(subscription),
				undeclaredTopic: NOT_DECLARED,
			});

		return this.settlerCreatingWith(this.starting);
	}

	private settlerCreatingWith(
		subscriptions: SubscriptionDeclarer,
	): DeclarationSettler {
		return new DeclarationSettler(this.record, {
			topic: (topic) => this.topics.declare(topic),
			position: (subscription, topic) =>
				subscriptions.declare(subscription, topic),
			undeclaredTopic: WAITING,
		});
	}
}
