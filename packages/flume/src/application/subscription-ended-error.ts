import { describeTarget } from "../domain/topology-target";
import { CausedError } from "../ports/caused-error";
import {
	ConsumerFailure,
	ConsumerFailureReason,
} from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";
import { END_MEANING } from "./topology-end";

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
			`${describeTarget({ topic, subscription })} ended (${reason}): ${meaningOf(reason)}`,
			cause,
		);
		this.name = "SubscriptionEndedError";
		this.topic = topic;
		this.subscription = subscription;
		this.reason = reason;
	}
}

function meaningOf(reason: ConsumerFailureReason): string {
	switch (reason) {
		case "permission":
			return "it lacks a permission it needs";
		case "failed":
			return "it hit a failure that trying again cannot fix";
		default:
			return `it or its topic ${END_MEANING[reason]}`;
	}
}
