import {
	connect,
	ConnectionOptions,
	NatsConnection,
} from "@nats-io/transport-node";

export function dialToVersion(
	version: string,
): (options?: ConnectionOptions) => Promise<NatsConnection> {
	return async (options) => {
		const connection = await connect(options);
		if (connection.info === undefined) {
			throw new Error("the connection has no server info");
		}

		connection.info.version = version;

		return connection;
	};
}
