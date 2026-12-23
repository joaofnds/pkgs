import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";
import { isApiError } from "./is-api-error";

const ACCOUNT_LIMITS_EXCEEDED = 10002;
const INSUFFICIENT_RESOURCES = 10023;
const INSUFFICIENT_STORAGE = 10047;
const STREAM_STORE_FAILED = 10077;
const DUPLICATE_MESSAGE_IN_PROCESS = 10158;

export function duplicateInProcess(cause: unknown): boolean {
	return isApiError(cause, DUPLICATE_MESSAGE_IN_PROCESS);
}

export function foundNoResponder(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		cause.cause instanceof RequestError &&
		cause.cause.isNoResponders()
	);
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

export function deniedPermission(cause: unknown): boolean {
	return (
		cause instanceof RequestError &&
		cause.cause instanceof PermissionViolationError
	);
}
