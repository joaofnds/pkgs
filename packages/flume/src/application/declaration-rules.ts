import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicSettings } from "../domain/topic-entry";
import { Declaration } from "../ports/declaration";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclarationTally } from "./declaration-tally";
import {
	EndedEntry,
	endedIfUnreadable,
	PositionOutcome,
	RETIRED,
	SubscriptionOutcome,
	TopicOutcome,
	WaitingEntry,
} from "./entry-outcome";
import { topicEntry } from "./entry-ref";
import { GoverningSettings } from "./recorded-settings";
import { TopologyRecord } from "./topology-record";

export interface EntryRules {
	readonly topic: (declaration: TopicDeclaration) => Promise<TopicOutcome>;
	readonly position: (
		subscription: Subscription,
		topic: TopicSettings,
	) => Promise<PositionOutcome>;
	readonly undeclaredTopic: (
		subscription: Subscription,
	) => Promise<EndedEntry | WaitingEntry>;
}

export class DeclarationRules {
	constructor(
		private readonly record: TopologyRecord,
		private readonly entries: EntryRules,
	) {}

	async apply({
		topics,
		subscriptions,
	}: Declaration): Promise<DeclarationOutcome> {
		const tally = new DeclarationTally();
		const outcomes = new Map<string, TopicOutcome>();
		const ready = new Map<string, GoverningSettings>();
		const topicSettings = new Map<string, TopicSettings>();

		for (const declaration of topics) {
			const outcome = await this.applyToTopic(declaration);

			outcomes.set(declaration.topic.name, outcome);
			tally.topic(declaration.topic, outcome);

			if (outcome.kind === "declared") {
				topicSettings.set(declaration.topic.name, outcome.settings);
			}
		}

		for (const subscription of subscriptions) {
			const topicKey = subscription.topic.name;
			const topic = outcomes.get(topicKey);
			const outcome = topic
				? await this.onTopic(topic, subscription)
				: await this.applyToSubscription(subscription);

			tally.subscription(subscription, outcome);

			if (outcome.kind === "declared") {
				ready.set(subscription.key(), outcome.settings);
				topicSettings.set(topicKey, outcome.settings.topic);
			}
		}

		return { ...tally.report(), ready, topicSettings };
	}

	applyToTopic(declaration: TopicDeclaration): Promise<TopicOutcome> {
		return endedIfUnreadable(() => this.entries.topic(declaration));
	}

	applyToSubscription(
		subscription: Subscription,
	): Promise<SubscriptionOutcome> {
		return endedIfUnreadable(() => this.onRecordedTopic(subscription));
	}

	private async onRecordedTopic(
		subscription: Subscription,
	): Promise<SubscriptionOutcome> {
		const recorded = await this.record.maybeEntry(
			topicEntry(subscription.topic),
		);
		if (recorded === undefined) {
			return this.entries.undeclaredTopic(subscription);
		}

		if (recorded.state === "retired") return RETIRED;

		return this.onTopic(
			{ kind: "declared", drift: [], settings: recorded.settings },
			subscription,
		);
	}

	private async onTopic(
		topic: TopicOutcome,
		subscription: Subscription,
	): Promise<SubscriptionOutcome> {
		if (topic.kind !== "declared") return topic;

		const position = await endedIfUnreadable(() =>
			this.entries.position(subscription, topic.settings),
		);
		if (position.kind !== "declared") return position;

		const { drift, terms } = position;

		return {
			kind: "declared",
			drift,
			settings: { terms, topic: topic.settings },
		};
	}
}
