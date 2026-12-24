import { CausedError } from "../ports/caused-error";
import {
	ConsumerFailure,
	ConsumerFailureReason,
} from "../ports/consumer-observation";

export class SubscriptionEndedError extends CausedError {
	readonly reason: ConsumerFailureReason;

	constructor({ reason, cause }: ConsumerFailure) {
		super(`the subscription ended: ${reason}`, cause);
		this.name = "SubscriptionEndedError";
		this.reason = reason;
	}
}
