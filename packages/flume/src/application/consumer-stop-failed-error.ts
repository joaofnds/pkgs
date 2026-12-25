import { describeTarget } from "../domain/topology-target";
import { CausedError } from "../ports/caused-error";

export class ConsumerStopFailedError extends CausedError {
	readonly topic: string;
	readonly subscription: string;

	constructor({
		topic,
		subscription,
		cause,
	}: {
		readonly topic: string;
		readonly subscription: string;
		readonly cause: unknown;
	}) {
		super(`${describeTarget({ topic, subscription })} failed to stop`, cause);
		this.name = "ConsumerStopFailedError";
		this.topic = topic;
		this.subscription = subscription;
	}
}
