import {
	ConnectionOptions,
	connect,
	NatsConnection,
} from "@nats-io/transport-node";

export class RecordedDials {
	readonly connections: NatsConnection[] = [];

	readonly dial = async (options?: ConnectionOptions) => {
		const connection = await connect(options);

		this.connections.push(connection);

		return connection;
	};
}
