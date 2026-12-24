import { NatsPublisher } from "../nats-publisher";

export function publisherRefusedWith(cause: Error): NatsPublisher {
	return new NatsPublisher({
		maybeSession: () => ({
			connection: { flush: async () => {}, closed: async () => {} },
			state: { connected: true },
		}),
		streams: { publish: () => Promise.reject(cause) },
		deduplication: false,
	});
}
