import {
	ConsumerBindingError,
	ConsumerFailureReason,
	PublishAdmissionError,
} from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { JetStreamStatusError } from "@nats-io/jetstream/internal";
import {
	AuthorizationError,
	ClosedConnectionError,
	ConnectionError,
	PermissionViolationError,
	RequestError,
	TimeoutError,
	UserAuthenticationExpiredError,
} from "@nats-io/nats-core";

import { BrokerNotConnectedError } from "./broker-not-connected-error";

/** An authenticated management read can report temporary cluster unavailability during election. */
export function isJetStreamTemporarilyUnavailable(cause: unknown): boolean {
	const error = underlyingCause(cause);
	return (
		error instanceof JetStreamApiError &&
		error.status === 503 &&
		error.code === 10008
	);
}

function underlyingCause(cause: unknown): unknown {
	const wrappers = new Set<Error>();
	while (
		(cause instanceof RequestError || cause instanceof ConnectionError) &&
		cause.cause !== undefined
	) {
		if (wrappers.has(cause)) return null;
		wrappers.add(cause);
		cause = cause.cause;
	}
	return cause;
}

export function natsFailureReason(
	cause: unknown,
	fallback: ConsumerFailureReason,
): ConsumerFailureReason {
	return classify(underlyingCause(cause), fallback);
}

function classify(
	error: unknown,
	fallback: ConsumerFailureReason,
): ConsumerFailureReason {
	if (error instanceof ConsumerBindingError) return error.reason;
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

const transientSocketCodes = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"EPIPE",
	"ETIMEDOUT",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EAI_AGAIN",
]);

export function natsConnectionFailure(cause: unknown): ConsumerFailureReason {
	const error = underlyingCause(cause);
	const transient =
		error === undefined ||
		error instanceof ConnectionError ||
		error instanceof ClosedConnectionError ||
		error instanceof TimeoutError ||
		(error instanceof Error &&
			"code" in error &&
			transientSocketCodes.has(String(error.code)));
	return classify(error, transient ? "exhausted" : "failed");
}

export function capacityRefusal(cause: unknown): boolean {
	const error = underlyingCause(cause);
	return error instanceof PublishAdmissionError && error.reason === "capacity";
}

export function retryableInspection(cause: unknown): boolean {
	const error = underlyingCause(cause);
	return (
		isJetStreamTemporarilyUnavailable(error) ||
		error instanceof BrokerNotConnectedError ||
		capacityRefusal(error) ||
		natsConnectionFailure(error) === "exhausted"
	);
}
