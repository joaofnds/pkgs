import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { Declaration } from "../ports/declaration";
import { TopologyStore } from "../ports/topology-store";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclarationRules } from "./declaration-rules";
import {
	EndedEntry,
	NOT_DECLARED,
	WaitingEntry,
	waiting,
} from "./entry-outcome";
import { InstancePositionSource } from "./instance-position-source";
import { Recreation } from "./recreation";
import { SharedPositionSource } from "./shared-position-source";
import { SubscriptionDeclarer } from "./subscription-declarer";
import { TOPIC_NOT_DECLARED } from "./subscription-wait";
import { TopicDeclarer } from "./topic-declarer";
import { TopologyRecord } from "./topology-record";
import { UnreadPositionSource } from "./unread-position-source";

const NOTHING_RECREATED: Recreation = { topics: [], subscriptions: [] };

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

	rulesToDeclare(): DeclarationRules {
		return this.rulesCreatingWith(this.deploying, NOTHING_RECREATED);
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
			undeclaredTopic: (subscription) => this.declareAhead(subscription),
		});
	}

	private async declareAhead(
		subscription: Subscription,
	): Promise<EndedEntry | WaitingEntry> {
		if (subscription.delivery === DeliveryMode.Competing) {
			await this.topics.createAhead(subscription);
		}

		const position = await this.deploying.declareAhead(subscription);
		if (position.kind === "ended") return position;

		return waiting(TOPIC_NOT_DECLARED);
	}
}
