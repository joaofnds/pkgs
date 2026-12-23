import { JetStreamApiError } from "@nats-io/jetstream";

export function apiError(code: number): JetStreamApiError {
	return new JetStreamApiError({
		code: 400,
		err_code: code,
		description: "refused",
	});
}
