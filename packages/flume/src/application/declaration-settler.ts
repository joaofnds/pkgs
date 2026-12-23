import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicSettings } from "../domain/topic-entry";
import { Declaration } from "../ports/declaration";
import { DeclarationOutcome } from "./declaration-outcome";
import {
	EndedEntry,
	endingUnreadable,
	PositionSettlement,
	RETIRED,
	SubscriptionSettlement,
	TopicSettlement,
	Waiting,
} from "./declaration-settlement";
import { DeclarationTally } from "./declaration-tally";
import { topicEntry } from "./entry-ref";
import { GoverningSettings } from "./recorded-settings";
import { TopologyRecord } from "./topology-record";

export interface SettlingRules {
	readonly topic: (declaration: TopicDeclaration) => Promise<TopicSettlement>;
	readonly position: (
		subscription: Subscription,
		topic: TopicSettings,
	) => Promise<PositionSettlement>;
	readonly undeclaredTopic: EndedEntry | Waiting;
}

export class DeclarationSettler {
	constructor(
		private readonly record: TopologyRecord,
		private readonly rules: SettlingRules,
	) {}

	async settle({
		topics,
		subscriptions,
	}: Declaration): Promise<DeclarationOutcome> {
		const tally = new DeclarationTally();
		const settled = new Map<string, TopicSettlement>();
		const ready = new Map<string, GoverningSettings>();
		const retentions = new Map<string, TopicSettings>();

		for (const declaration of topics) {
			const { topic } = declaration;
			const settlement = await this.settleTopic(declaration);

			settled.set(topic.key(), settlement);
			tally.topic(topic, settlement);

			if (settlement.kind === "declared")
				retentions.set(topic.key(), settlement.retention);
		}

		for (const subscription of subscriptions) {
			const topicKey = subscription.topic.key();
			const topic = settled.get(topicKey);
			const settlement = topic
				? await this.onTopic(topic, subscription)
				: await this.settleSubscription(subscription);

			tally.subscription(subscription, settlement);

			if (settlement.kind === "declared") {
				ready.set(subscription.key(), settlement.settings);
				retentions.set(topicKey, settlement.settings.retention);
			}
		}

		return { ...tally.report(), ready, retentions };
	}

	settleTopic(declaration: TopicDeclaration): Promise<TopicSettlement> {
		return endingUnreadable(() => this.rules.topic(declaration));
	}

	async settleSubscription(
		subscription: Subscription,
	): Promise<SubscriptionSettlement> {
		const topic = await endingUnreadable(() =>
			this.recordedTopic(subscription.topic),
		);

		return this.onTopic(topic, subscription);
	}

	private async onTopic(
		topic: TopicSettlement | Waiting,
		subscription: Subscription,
	): Promise<SubscriptionSettlement> {
		if (topic.kind !== "declared") return topic;

		const { retention } = topic;
		const position = await endingUnreadable(() =>
			this.rules.position(subscription, retention),
		);
		if (position.kind !== "declared") return position;

		const { drift, terms } = position;

		return { kind: "declared", drift, settings: { terms, retention } };
	}

	private async recordedTopic(
		topic: Topic,
	): Promise<TopicSettlement | Waiting> {
		const recorded = await this.record.entry(topicEntry(topic));
		if (recorded === undefined) return this.rules.undeclaredTopic;

		if (recorded.state === "retired") return RETIRED;

		return { kind: "declared", drift: [], retention: recorded.settings };
	}
}
