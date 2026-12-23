import { validateName } from "./name";
import { Topic } from "./topic";

export class SubscriptionAddress {
	readonly topic: Topic;
	readonly namespace: string;
	readonly name: string;

	constructor(props: {
		readonly topic: Topic;
		readonly namespace: string;
		readonly name: string;
	}) {
		const { topic, namespace, name } = props;

		validateName(name, "subscription");
		validateName(namespace, "namespace");

		this.topic = topic;
		this.namespace = namespace;
		this.name = name;
		Object.freeze(this);
	}

	key(): string {
		return subscriptionKey(this);
	}
}

export function subscriptionKey(address: {
	readonly topic: Topic;
	readonly namespace: string;
	readonly name: string;
}): string {
	return JSON.stringify([address.topic.name, address.namespace, address.name]);
}
