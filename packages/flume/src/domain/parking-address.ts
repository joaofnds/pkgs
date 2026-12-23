import { validateName } from "./name";
import { Topic } from "./topic";

export class ParkingAddress {
	readonly topic: Topic;
	readonly namespace: string;
	readonly subscription: string;
	private readonly identity: string;

	constructor(props: {
		topic: Topic;
		namespace: string;
		subscription: string;
	}) {
		const { topic, namespace, subscription } = props;

		validateName(subscription, "subscription");
		validateName(namespace, "namespace");
		this.topic = topic;
		this.namespace = namespace;
		this.subscription = subscription;
		this.identity = JSON.stringify([
			"parking",
			topic.name,
			namespace,
			subscription,
		]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	equals(other: ParkingAddress): boolean {
		return this.key() === other.key();
	}
}
