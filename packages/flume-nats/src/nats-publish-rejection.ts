import { JetStreamApiError } from "@nats-io/jetstream";
import { RequestError } from "@nats-io/transport-node";

// the client reports a subject no stream binds as JetStream being off, with
// the server's no-responders reply as the cause
export function isRejected(error: unknown): boolean {
	if (error instanceof JetStreamApiError) {
		// 10077 is a general storage error. Only capacity refusals establish
		// that the record did not enter the stream.
		return (
			error.code === 10060 ||
			(error.code === 10077 &&
				(error.message === "maximum messages exceeded" ||
					error.message === "maximum bytes exceeded"))
		);
	}

	return (
		error instanceof Error &&
		error.cause instanceof RequestError &&
		error.cause.isNoResponders()
	);
}
