import { TopicSettings } from "../domain/topic-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { GoverningSettings } from "./recorded-settings";
import { SubscriptionWait } from "./subscription-wait";
import { SubscriptionEnd, TopicEnd } from "./topology-end";

export interface DeclarationReport {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly SubscriptionWait[];
	readonly ended: readonly SubscriptionEnd[];
	readonly endedTopics: readonly TopicEnd[];
}

export interface DeclarationOutcome extends DeclarationReport {
	readonly ready: ReadonlyMap<string, GoverningSettings>;
	readonly topicSettings: ReadonlyMap<string, TopicSettings>;
}
