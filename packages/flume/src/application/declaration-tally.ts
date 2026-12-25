import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyDriftObservation } from "../ports/probe";
import { DeclarationReport } from "./declaration-outcome";
import { DeclaredEntry, EndedEntry, WaitingEntry } from "./entry-outcome";
import { SubscriptionWait } from "./subscription-wait";
import { endOf, TopicEnd, TopologyEnd } from "./topology-end";

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: SubscriptionWait[] = [];
	private readonly ended: TopologyEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];

	topic(topic: Topic, outcome: DeclaredEntry | EndedEntry): void {
		switch (outcome.kind) {
			case "declared":
				this.drift.push(...outcome.drift);
				return;
			case "ended":
				this.endedTopics.push({ topic, reason: outcome.reason });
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
				this.ended.push(endOf(subscription, outcome));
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
