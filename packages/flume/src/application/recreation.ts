import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";

/** The retired or lost topics and subscriptions a declaration may create again. */
export interface Recreation {
	readonly topics: readonly TopicDeclaration[];
	readonly subscriptions: readonly Subscription[];
}
