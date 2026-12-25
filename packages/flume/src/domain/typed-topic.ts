import { Topic } from "./topic";

export interface TypedTopic<T = unknown> {
	readonly name: string;
	readonly parse: (payload: unknown) => T;
}

export function topicOf(topic: string | { readonly name: string }): Topic {
	if (typeof topic === "object" && topic !== null) return new Topic(topic.name);

	return new Topic(topic);
}
