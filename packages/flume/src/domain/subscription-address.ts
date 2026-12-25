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
	}

	key(): string {
		return JSON.stringify([this.topic.name, this.namespace, this.name]);
	}
}
