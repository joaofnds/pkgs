import { TypedTopic } from "../domain/typed-topic";

export interface TopicTarget<T = unknown> {
	readonly topic: string | TypedTopic<T>;
}
