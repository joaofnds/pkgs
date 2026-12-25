import { TopicTarget } from "./topic-target";

export interface SubscriptionTarget<T = unknown> extends TopicTarget<T> {
	readonly subscription: string;
}
