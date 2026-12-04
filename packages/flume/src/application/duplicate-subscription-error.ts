export class DuplicateSubscriptionError extends Error {
	override readonly name = "DuplicateSubscriptionError";
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;

	constructor(props: {
		topic: string;
		namespace: string;
		subscription: string;
	}) {
		super(
			`subscription "${props.subscription}" of namespace "${props.namespace}" on topic "${props.topic}" is already registered`,
		);
		this.topic = props.topic;
		this.namespace = props.namespace;
		this.subscription = props.subscription;
	}
}
