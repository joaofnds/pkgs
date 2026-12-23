import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyDriftObservation } from "../ports/probe";
import { DeclarationReport, PositionRefusal } from "./declaration-outcome";
import {
	DeclaredEntry,
	EndedEntry,
	PositionRefused,
	Waiting,
} from "./declaration-settlement";
import { endOf, TopicEnd, TopologyEnd } from "./topology-end";

export class DeclarationTally {
	private readonly drift: TopologyDriftObservation[] = [];
	private readonly waiting: Subscription[] = [];
	private readonly refusedPositions: PositionRefusal[] = [];
	private readonly ended: TopologyEnd[] = [];
	private readonly endedTopics: TopicEnd[] = [];

	topic(topic: Topic, settlement: DeclaredEntry | EndedEntry): void {
		switch (settlement.kind) {
			case "declared":
				this.drift.push(...settlement.drift);
				return;
			case "ended":
				this.endedTopics.push({ topic, reason: settlement.reason });
				return;
		}
	}

	subscription(
		subscription: Subscription,
		settlement: DeclaredEntry | EndedEntry | PositionRefused | Waiting,
	): void {
		switch (settlement.kind) {
			case "declared":
				this.drift.push(...settlement.drift);
				return;
			case "ended":
				this.ended.push(endOf(subscription, settlement));
				return;
			case "position-refused":
				this.refusedPositions.push({ subscription, cause: settlement.cause });
				return;
			case "waiting":
				this.waiting.push(subscription);
				return;
		}
	}

	report(): DeclarationReport {
		return {
			drift: this.drift,
			waiting: this.waiting,
			refusedPositions: this.refusedPositions,
			ended: this.ended,
			endedTopics: this.endedTopics,
		};
	}
}
