import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";

export interface Declaration {
	readonly topics: readonly TopicDeclaration[];
	readonly subscriptions: readonly Subscription[];
}
