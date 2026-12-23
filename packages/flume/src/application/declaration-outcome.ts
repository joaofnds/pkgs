import { Subscription } from "../domain/subscription";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { RecordedSettings } from "./recorded-settings";
import { TopicEnd, TopologyEnd } from "./topology-end";

export interface DeclarationOutcome extends RecordedSettings {
	readonly drift: readonly TopologyDriftObservation[];
	readonly waiting: readonly Subscription[];
	/** Broadcast subscriptions whose instance position the server refused to create. */
	readonly refusedPositions: readonly PositionRefusal[];
	readonly ended: readonly TopologyEnd[];
	readonly endedTopics: readonly TopicEnd[];
}

export interface PositionRefusal {
	readonly subscription: Subscription;
	readonly cause: TopologyWriteRefusedError;
}
