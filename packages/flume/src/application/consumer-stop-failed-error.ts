export class ConsumerStopFailedError extends Error {
	readonly topic: string;
	readonly subscription: string;

	constructor(props: {
		readonly topic: string;
		readonly subscription: string;
		readonly cause: unknown;
	}) {
		super(
			`the consumer for topic "${props.topic}" and subscription "${props.subscription}" failed to stop`,
			{ cause: props.cause },
		);
		this.name = "ConsumerStopFailedError";
		this.topic = props.topic;
		this.subscription = props.subscription;
	}
}
