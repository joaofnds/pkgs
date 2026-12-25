import { DeliveryMode } from "../domain/delivery-mode";
import { TopologyStore } from "../ports/topology-store";
import { Declaration } from "./declaration";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclarationRules } from "./declaration-rules";
import { NOT_DECLARED, waiting } from "./entry-outcome";
import { InstancePositionSource } from "./instance-position-source";
import { Recreation } from "./recreation";
import { SharedPositionSource } from "./shared-position-source";
import { SubscriptionDeclarer } from "./subscription-declarer";
import { TOPIC_NOT_DECLARED } from "./subscription-wait";
import { TopicDeclarer } from "./topic-declarer";
import { TopologyRecord } from "./topology-record";
import { UnownedTopicPositionSource } from "./unowned-topic-position-source";
import { UnreadPositionSource } from "./unread-position-source";

const NOTHING_RECREATED: Recreation = { topics: [], subscriptions: [] };

export class Declarer {
	private readonly record: TopologyRecord;
	private readonly topics: TopicDeclarer;
	private readonly starting: SubscriptionDeclarer;
	private readonly deploying: SubscriptionDeclarer;
	private readonly ahead: SubscriptionDeclarer;

	constructor(store: TopologyStore) {
		const shared = new SharedPositionSource(store);
		const unread = new UnreadPositionSource();

		this.record = new TopologyRecord(store);
		this.topics = new TopicDeclarer(store, this.record);
		this.starting = new SubscriptionDeclarer(this.record, {
			[DeliveryMode.Competing]: shared,
			[DeliveryMode.Broadcast]: new InstancePositionSource(store),
		});
		this.deploying = new SubscriptionDeclarer(this.record, {
			[DeliveryMode.Competing]: shared,
			[DeliveryMode.Broadcast]: unread,
		});
		this.ahead = new SubscriptionDeclarer(this.record, {
			[DeliveryMode.Competing]: new UnownedTopicPositionSource(
				this.topics,
				shared,
			),
			[DeliveryMode.Broadcast]: unread,
		});
	}

	async declare(
		declaration: Declaration,
		{ recreate }: { readonly recreate: Recreation } = {
			recreate: NOTHING_RECREATED,
		},
	): Promise<DeclarationOutcome> {
		for (const topic of recreate.topics) {
			await this.topics.requireRecreatable(topic);
		}
		return this.rulesCreatingWith(this.deploying, recreate).apply(declaration);
	}

	rulesToStart(mode: DeclarationMode): DeclarationRules {
		if (mode === "verify") {
			return new DeclarationRules(this.record, {
				topic: (topic) => this.topics.verify(topic),
				position: (subscription) => this.starting.verify(subscription),
				undeclaredTopic: async () => NOT_DECLARED,
			});
		}

		return this.rulesCreatingWith(this.starting, NOTHING_RECREATED);
	}

	private rulesCreatingWith(
		subscriptions: SubscriptionDeclarer,
		recreation: Recreation,
	): DeclarationRules {
		return new DeclarationRules(this.record, {
			topic: (topic) =>
				recreation.topics.includes(topic)
					? this.topics.recreate(topic)
					: this.topics.declare(topic),
			position: (subscription, topic) =>
				recreation.subscriptions.includes(subscription)
					? subscriptions.recreate(subscription, topic)
					: subscriptions.declare(subscription, topic),
			undeclaredTopic: async (subscription) => {
				const position = recreation.subscriptions.includes(subscription)
					? await this.ahead.recreateAhead(subscription)
					: await this.ahead.declareAhead(subscription);
				if (position.kind === "ended") return position;

				return waiting(TOPIC_NOT_DECLARED);
			},
		});
	}
}
