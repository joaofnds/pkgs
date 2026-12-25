import { describeTarget } from "../domain/topology-target";
import { CausedError } from "../ports/caused-error";
import {
	ConsumerFailure,
	ConsumerFailureReason,
} from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";
import { END_MEANING } from "./topology-end";

const MEANING: Readonly<Record<ConsumerFailureReason, string>> = {
	...END_MEANING,
	permission: "lacks a permission it needs",
	failed: "could not read its events",
};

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
			`${describeTarget({ topic, subscription })} ended (${reason}): it ${MEANING[reason]}`,
			cause,
		);
		this.name = "SubscriptionEndedError";
		this.topic = topic;
		this.subscription = subscription;
		this.reason = reason;
	}
}
