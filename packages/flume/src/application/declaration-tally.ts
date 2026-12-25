import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyDriftObservation } from "../ports/probe";
import { DeclarationReport } from "./declaration-outcome";
import { DeclaredEntry, EndedEntry, WaitingEntry } from "./entry-outcome";
import { SubscriptionWait } from "./subscription-wait";
import { SubscriptionEnd, TopicEnd } from "./topology-end";

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: SubscriptionWait[] = [];
	private readonly ended: SubscriptionEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];

	topic(topic: Topic, outcome: DeclaredEntry | EndedEntry): void {
		switch (outcome.kind) {
			case "declared":
				this.drift.push(...outcome.drift);
				return;
			case "ended":
				this.endedTopics.push({ topic, reason: outcome.ending.reason });
				return;
		}
	}

	subscription(
		subscription: Subscription,
		outcome: DeclaredEntry | EndedEntry | WaitingEntry,
	): void {
		switch (outcome.kind) {
			case "declared":
				this.drift.push(...outcome.drift);
				return;
			case "ended":
				this.ended.push({ subscription, ending: outcome.ending });
				return;
			case "waiting":
				this.waiting.push({ subscription, state: outcome.state });
				return;
		}
	}

	report(): DeclarationReport {
		return {
			drift: this.drift,
			waiting: this.waiting,
			ended: this.ended,
			endedTopics: this.endedTopics,
		};
	}
}
