import { SubscriptionSource } from "./entry-source";

export class DuplicateSubscriptionError extends Error {
	override readonly name = "DuplicateSubscriptionError";
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;

	constructor({ topic, namespace, subscription }: SubscriptionSource) {
		super(
			`subscription "${subscription}" of namespace "${namespace}" on topic "${topic}" is already registered`,
		);
		this.topic = topic;
		this.namespace = namespace;
		this.subscription = subscription;
	}
}
