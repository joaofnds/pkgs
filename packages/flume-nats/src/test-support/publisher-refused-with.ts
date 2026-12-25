import { NatsPublisher, PublishingSession } from "../nats-publisher";

const FLUSHING: PublishingSession = {
	connection: { flush: async () => {} },
	state: { connected: true, onChange: () => () => {} },
};

export function publisherRefusedWith(
	cause: Error,
	session: PublishingSession = FLUSHING,
): NatsPublisher {
	return new NatsPublisher({
		maybeSession: () => session,
		streams: { publish: () => Promise.reject(cause) },
		deduplication: false,
	});
}
