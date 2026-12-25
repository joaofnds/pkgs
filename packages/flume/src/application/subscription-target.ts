import { TypedTopic } from "../domain/typed-topic";
import { TopicTarget } from "./topic-target";

export interface SubscriptionTarget<
	T extends string | TypedTopic = string | TypedTopic,
> extends TopicTarget<T> {
	readonly subscription: string;
}
