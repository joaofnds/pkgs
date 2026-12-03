import {
	ConsumerBindingError,
	ConsumerFailureReason,
	InvalidFlumeConfigurationError,
	TopologyMismatchError,
} from "@joaofnds/flume";
import { ClientClosedError, ErrorReply, ReconnectStrategyError } from "redis";
import { BrokerClosedError } from "./broker-closed-error";
import { BrokerError } from "./broker-error";
import { ReadDeadlineError } from "./read-deadline-error";
import { UnsupportedRetryDelayError } from "./unsupported-retry-delay-error";

export function isClientClosedError(error: unknown): boolean {
	return error instanceof ClientClosedError;
}

export function isNoGroupError(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("NOGROUP");
}

export function isReadDeadlineError(error: unknown): boolean {
	return error instanceof ReadDeadlineError;
}

export function asBrokerError(error: unknown): BrokerError {
	if (error instanceof BrokerError) return error;

	if (isClientClosedError(error)) {
		return new BrokerClosedError({ cause: error });
	}
	return new BrokerError("redis command failed", { cause: error });
}

export function commandFailure(
	error: unknown,
): ConsumerFailureReason | undefined {
	if (error instanceof ConsumerBindingError) return error.reason;
	if (!(error instanceof ErrorReply)) return;

	if (isNoGroupError(error)) return "missing-topology";

	if (/^(?:WRONGPASS|NOAUTH|NOPERM)\b/.test(error.message)) return "refused";
}

// A route check that failed for any reason but the topology itself is retried
// on a fresh connection, because a slow or vanished reply says nothing about
// the routes.
export function routeFailure(
	error: unknown,
): ConsumerFailureReason | undefined {
	if (
		error instanceof TopologyMismatchError ||
		error instanceof UnsupportedRetryDelayError
	)
		return "failed";
	return commandFailure(error);
}

export function connectionFailure(error: unknown): ConsumerFailureReason {
	if (
		error instanceof ReconnectStrategyError &&
		error.originalError instanceof InvalidFlumeConfigurationError
	)
		return "refused";

	const cause =
		error instanceof ReconnectStrategyError ? error.socketError : error;
	return commandFailure(cause) ?? "exhausted";
}
