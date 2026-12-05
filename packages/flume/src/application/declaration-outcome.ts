import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyDriftObservation } from "../ports/probe";
import { TopicEnd, TopologyEnd, TopologyEndReason } from "./topology-end";

export interface DeclarationOutcome {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly TopicEnd[];
}

type Settlement =
	| {
			readonly kind: "declared";
			readonly drift: readonly TopologyDriftObservation[];
	  }
	| { readonly kind: "ended"; readonly reason: TopologyEndReason }
	| { readonly kind: "waiting" };

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: Subscription[] = [];
	private readonly ended: TopologyEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];

	topic(topic: Topic, settlement: Settlement): void {
		if (settlement.kind === "declared") this.drift.push(...settlement.drift);
		else if (settlement.kind === "ended")
			this.endedTopics.push({ topic, reason: settlement.reason });
	}

	subscription(subscription: Subscription, settlement: Settlement): void {
		if (settlement.kind === "declared") this.drift.push(...settlement.drift);
		else if (settlement.kind === "ended")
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
		};
	}
}
