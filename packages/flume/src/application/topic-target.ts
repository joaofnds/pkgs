import { TypedTopic } from "../domain/typed-topic";

export interface TopicTarget<
	T extends string | TypedTopic = string | TypedTopic,
> {
	readonly topic: T;
}
