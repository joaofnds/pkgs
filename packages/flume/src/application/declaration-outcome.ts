import { Subscription } from "../domain/subscription";
import { TopicSettings } from "../domain/topic-entry";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { GoverningSettings } from "./recorded-settings";
import { TopicEnd, TopologyEnd } from "./topology-end";

export interface PositionRefusal {
	readonly subscription: Subscription;
	readonly cause: TopologyWriteRefusedError;
}

export interface DeclarationReport {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	readonly refusedPositions: readonly PositionRefusal[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly TopicEnd[];
}

export interface DeclarationOutcome extends DeclarationReport {
	readonly ready: ReadonlyMap<string, GoverningSettings>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
