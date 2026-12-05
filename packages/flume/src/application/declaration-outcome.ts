import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyDriftObservation } from "../ports/probe";
import { SubscriptionTerms } from "./governing-terms";
import { TopicEnd, TopologyEnd, TopologyEndReason } from "./topology-end";

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly TopicEnd[];
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly ages: ReadonlyMap<string, number>;
}

type Settlement =
	| {
			readonly kind: "declared";
			readonly drift: readonly TopologyDriftObservation[];
			readonly terms?: SubscriptionTerms;
			readonly topicAgeMs?: number;
	  }
	| { readonly kind: "ended"; readonly reason: TopologyEndReason }
	| { readonly kind: "waiting" };

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: Subscription[] = [];
	private readonly ended: TopologyEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];
	private readonly terms = new Map<string, SubscriptionTerms>();
	private readonly ages = new Map<string, number>();

	topic(topic: Topic, settlement: Settlement): void {
		if (settlement.kind === "declared") {
			this.drift.push(...settlement.drift);
			this.recordAge(topic, settlement.topicAgeMs);
		} else if (settlement.kind === "ended")
			this.endedTopics.push({ topic, reason: settlement.reason });
	}

	subscription(subscription: Subscription, settlement: Settlement): void {
		if (settlement.kind === "declared") {
			this.drift.push(...settlement.drift);
			if (settlement.terms !== undefined)
				this.terms.set(subscription.key(), settlement.terms);
			this.recordAge(subscription.topic, settlement.topicAgeMs);
		} else if (settlement.kind === "ended")
			this.ended.push({ subscription, reason: settlement.reason });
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
			ages: this.ages,
		};
	}

	private recordAge(topic: Topic, maxAgeMs: number | undefined): void {
		if (maxAgeMs !== undefined) this.ages.set(topic.key(), maxAgeMs);
	}
}
