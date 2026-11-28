import { ConsumerFailureReason } from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { JetStreamStatusError } from "@nats-io/jetstream/internal";
import {
	AuthorizationError,
	PermissionViolationError,
	RequestError,
	UserAuthenticationExpiredError,
} from "@nats-io/nats-core";

export function natsFailureReason(
	cause: unknown,
	fallback: ConsumerFailureReason,
): ConsumerFailureReason {
	const error = cause instanceof RequestError ? cause.cause : cause;
	if (
		error instanceof JetStreamApiError &&
		(error.code === JetStreamApiCodes.StreamNotFound ||
			error.code === JetStreamApiCodes.ConsumerNotFound)
	)
		return "missing-topology";

	if (
		(error instanceof JetStreamStatusError && error.code === 400) ||
		(error instanceof JetStreamApiError && error.status === 400) ||
		error instanceof AuthorizationError ||
		error instanceof PermissionViolationError ||
		error instanceof UserAuthenticationExpiredError
	)
		return "refused";

	return fallback;
}
