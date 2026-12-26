import {
	connect,
	ConnectionOptions,
	NatsConnection,
} from "@nats-io/transport-node";

export function dialFailingToClose(
	refusal: Error,
): (options?: ConnectionOptions) => Promise<NatsConnection> {
	return async (options) => {
		const connection = await connect(options);
		const close = connection.close.bind(connection);

		connection.close = async () => {
			await close();
			throw refusal;
		};

		return connection;
	};
}
