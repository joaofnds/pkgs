import { NatsConnection } from "@nats-io/transport-node";

interface OutageBytes {
	readonly disconnected: Promise<number>;
	readonly reconnected: Promise<number>;
}

export function outBytesAcrossOutage(connection: NatsConnection): OutageBytes {
	const disconnected = Promise.withResolvers<number>();
	const reconnected = Promise.withResolvers<number>();

	void (async () => {
		for await (const status of connection.status()) {
			if (status.type === "disconnect") {
				disconnected.resolve(connection.stats().outBytes);
			}
			if (status.type === "reconnect") {
				reconnected.resolve(connection.stats().outBytes);
			}
		}
	})();

	return {
		disconnected: disconnected.promise,
		reconnected: reconnected.promise,
	};
}
