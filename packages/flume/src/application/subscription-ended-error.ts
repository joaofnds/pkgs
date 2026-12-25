import { CausedError } from "../ports/caused-error";
import {
	ConsumerFailure,
	ConsumerFailureReason,
} from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";

export class SubscriptionEndedError extends CausedError {
	readonly topic: string;
	readonly subscription: string;
	readonly reason: ConsumerFailureReason;

	constructor({
		topic,
		subscription,
		reason,
		cause,
	}: SubscriptionObservation & ConsumerFailure) {
		super(
			`subscription "${subscription}" of topic "${topic}" ended: ${reason}`,
			cause,
		);
		this.name = "SubscriptionEndedError";
		this.topic = topic;
		this.subscription = subscription;
		this.reason = reason;
	}
}
