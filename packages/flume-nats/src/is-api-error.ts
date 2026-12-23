import { JetStreamApiError } from "@nats-io/jetstream";

export function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
