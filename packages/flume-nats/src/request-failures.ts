import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	PermissionViolationError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";

const ACCOUNT_LIMITS_EXCEEDED = 10002;
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;
const INSUFFICIENT_RESOURCES = 10023;
const CONSUMER_LIMIT_REACHED = 10026;
const INSUFFICIENT_MEMORY = 10028;
const INSUFFICIENT_STORAGE = 10047;
const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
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

export function foundNoResponder(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		cause.cause instanceof RequestError &&
		cause.cause.isNoResponders()
	);
}

function foundNoLeader(cause: unknown): boolean {
	return (
		isApiError(cause, SYSTEM_TEMPORARILY_UNAVAILABLE) ||
		foundNoResponder(cause) ||
		(cause instanceof RequestError && cause.isNoResponders())
	);
}

function foundUndecidedWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
}

function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
