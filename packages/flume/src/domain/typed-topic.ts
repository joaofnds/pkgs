import { Topic } from "./topic";

/** A topic whose payload has a type, because `parse` checks it. */
export interface TypedTopic<T = unknown> {
	readonly name: string;
	/**
	 * Returns the payload or throws, which parks the event. It gets what the codec
	 * read, so with JSON a `Date` is a string.
	 */
	readonly parse: (payload: unknown) => T;
}

export function topicOf(topic: string | { readonly name: string }): Topic {
	if (typeof topic === "object" && topic !== null) return new Topic(topic.name);

	return new Topic(topic);
}
