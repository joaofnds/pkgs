import {
	JetStreamError,
	JetStreamStatusError,
} from "@nats-io/jetstream/internal";

const NO_RESPONDERS = 503;

export function isUnansweredPull(error: unknown): boolean {
	if (error instanceof JetStreamStatusError)
		return error.code === NO_RESPONDERS;
	// In a pull, the driver throws a bare JetStreamError only when the server's
	// heartbeats stopped arriving, so the type alone identifies that failure.
	return error instanceof JetStreamError;
}
