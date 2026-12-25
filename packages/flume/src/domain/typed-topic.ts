import { InvalidDeclarationError } from "./invalid-declaration-error";
import { Topic } from "./topic";

export interface TypedTopic<T = unknown> {
	readonly name: string;
	/**
	 * Returns the payload, or throws to park the event before a handler runs. It
	 * gets what the codec read, so with JSON a `Date` is a string. It cannot be
	 * async.
	 */
	readonly parse: (payload: unknown) => T;
}

export function topicOf(topic: string | { readonly name: string }): Topic {
	if (typeof topic === "object" && topic !== null) return new Topic(topic.name);

	return new Topic(topic);
}

export function payloadParseOf(
	topic: string | TypedTopic,
): TypedTopic["parse"] {
	if (typeof topic === "string") return unchecked;

	if (typeof topic.parse !== "function") {
		throw new InvalidDeclarationError({
			field: "subscription.topic.parse",
			requirement: "a function that returns the payload or throws",
		});
	}

	return (payload) => checked(topic, payload);
}

export function unchecked(payload: unknown): unknown {
	return payload;
}

function checked(topic: TypedTopic, payload: unknown): unknown {
	const parsed = topic.parse(payload);

	if (isPromise(parsed)) {
		void Promise.resolve(parsed).catch(() => {});

		throw new TypeError(
			`the parse of topic "${topic.name}" returned a promise, and it must return the payload`,
		);
	}

	return parsed;
}

function isPromise(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}
