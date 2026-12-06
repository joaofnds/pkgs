import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { SubscriptionTerms } from "./governing-terms";
import {
	SubscriptionEnding,
	TopicEnd,
	TopologyEnd,
	TopologyEndReason,
} from "./topology-end";

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly TopicEnd[];
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}

type Settlement =
	| {
			readonly kind: "declared";
			readonly drift: readonly TopologyDriftObservation[];
			readonly terms?: SubscriptionTerms;
			readonly topicRetention?: TopicSettings;
	  }
	| ({ readonly kind: "ended" } & SubscriptionEnding)
	| { readonly kind: "waiting" };

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: Subscription[] = [];
	private readonly ended: TopologyEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];
	private readonly terms = new Map<string, SubscriptionTerms>();
	private readonly retentions = new Map<string, TopicSettings>();

	topic(topic: Topic, settlement: Settlement): void {
		if (settlement.kind === "declared") {
			this.drift.push(...settlement.drift);
			this.recordRetention(topic, settlement.topicRetention);
		} else if (settlement.kind === "ended")
			this.endedTopics.push({ topic, reason: settlement.reason });
	}

	subscription(subscription: Subscription, settlement: Settlement): void {
		if (settlement.kind === "declared") {
			this.drift.push(...settlement.drift);
			if (settlement.terms !== undefined)
				this.terms.set(subscription.key(), settlement.terms);
			this.recordRetention(subscription.topic, settlement.topicRetention);
		} else if (settlement.kind === "ended")
			this.ended.push(endOf(subscription, settlement));
		else this.waiting.push(subscription);
	}

	topicEnd(topic: Topic): TopologyEndReason | undefined {
		return this.endedTopics.find((end) => end.topic.key() === topic.key())
			?.reason;
	}

	outcome(): DeclarationOutcome {
		return {
			drift: this.drift,
			waiting: this.waiting,
			ended: this.ended,
			endedTopics: this.endedTopics,
			terms: this.terms,
			retentions: this.retentions,
		};
	}

	private recordRetention(
		topic: Topic,
		retention: TopicSettings | undefined,
	): void {
		if (retention !== undefined) this.retentions.set(topic.key(), retention);
	}
}

function endOf(
	subscription: Subscription,
	ending: SubscriptionEnding,
): TopologyEnd {
	if (ending.reason === "lost")
		return { subscription, reason: ending.reason, lost: ending.lost };

	return { subscription, reason: ending.reason };
}
