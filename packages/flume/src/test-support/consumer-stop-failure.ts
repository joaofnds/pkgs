import { ConsumerStopFailedError } from "../application/consumer-stop-failed-error";
import { anError } from "./an-error";

export function consumerStopFailure(
	subscription: string,
	cause: Error,
): ConsumerStopFailedError {
	return anError(ConsumerStopFailedError, {
		topic: "user.created",
		subscription,
		cause,
	});
}
