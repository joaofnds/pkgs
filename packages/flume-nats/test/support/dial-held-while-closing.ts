import {
	connect,
	ConnectionOptions,
	NatsConnection,
} from "@nats-io/transport-node";

export function dialHeldWhileClosing(
	released: Promise<void>,
): (options?: ConnectionOptions) => Promise<NatsConnection> {
	return async (options) => {
		const connection = await connect(options);
		const close = connection.close.bind(connection);

		connection.close = async () => {
			await released;
			await close();
		};

		return connection;
	};
}
