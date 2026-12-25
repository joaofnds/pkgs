import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { jserrors } from "@nats-io/jetstream/internal";
import {
	PermissionViolationError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";

const ACCOUNT_LIMITS_EXCEEDED = 10002;
const NO_SUITABLE_PEERS = 10005;
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;
const INSUFFICIENT_RESOURCES = 10023;
const CONSUMER_LIMIT_REACHED = 10026;
const INSUFFICIENT_MEMORY = 10028;
const INSUFFICIENT_STORAGE = 10047;
const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
const REPLICAS_OUTSIDE_CLUSTER = 10074;
const STREAM_STORE_FAILED = 10077;
const CONSUMER_EXISTS_WITH_OTHER_SETTINGS = 10148;
const DUPLICATE_MESSAGE_IN_PROCESS = 10158;

export function isMissing(cause: unknown): boolean {
	return (
		isMissingStream(cause) ||
		isApiError(cause, JetStreamApiCodes.ConsumerNotFound)
	);
}

export function isMissingStream(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamNotFound);
}

export function existsWithOtherSettings(cause: unknown): boolean {
	return (
		isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS) ||
		isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)
	);
}

export function isLostWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequence);
}

export function meetsAnotherWrite(cause: unknown): boolean {
	return isLostWrite(cause) || foundUndecidedWrite(cause);
}

export function duplicateInProcess(cause: unknown): boolean {
	return isApiError(cause, DUPLICATE_MESSAGE_IN_PROCESS);
}

export function reachedStreamLimit(cause: unknown): boolean {
	return isApiError(cause, STREAM_STORE_FAILED);
}

export function reachedServerLimit(cause: unknown): boolean {
	return (
		isApiError(cause, ACCOUNT_LIMITS_EXCEEDED) ||
		isApiError(cause, INSUFFICIENT_RESOURCES) ||
		isApiError(cause, INSUFFICIENT_STORAGE)
	);
}

export function reachedConsumerLimit(cause: unknown): boolean {
	return isApiError(cause, CONSUMER_LIMIT_REACHED);
}

export function lacksServers(cause: unknown): boolean {
	return isApiError(cause, NO_SUITABLE_PEERS);
}

export function keepsReplicasOutsideCluster(cause: unknown): boolean {
	return isApiError(cause, REPLICAS_OUTSIDE_CLUSTER);
}

export function lacksMemory(cause: unknown): boolean {
	return isApiError(cause, INSUFFICIENT_MEMORY);
}

export function deniedPermission(cause: unknown): boolean {
	return (
		cause instanceof RequestError &&
		cause.cause instanceof PermissionViolationError
	);
}

export function wentUnanswered(cause: unknown): boolean {
	return (
		cause instanceof TimeoutError ||
		foundNoLeader(cause) ||
		foundUndecidedWrite(cause)
	);
}

/** The driver reports every request no server answers as "jetstream is not enabled", and holds the request's own failure as the cause. */
export function maybeNoResponders(cause: unknown): RequestError | undefined {
	const failure =
		cause instanceof jserrors.JetStreamNotEnabled ? cause.cause : cause;
	if (failure instanceof RequestError && failure.isNoResponders()) {
		return failure;
	}

	return undefined;
}

function foundNoLeader(cause: unknown): boolean {
	return (
		isApiError(cause, SYSTEM_TEMPORARILY_UNAVAILABLE) ||
		maybeNoResponders(cause) !== undefined
	);
}

function foundUndecidedWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
}

function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
