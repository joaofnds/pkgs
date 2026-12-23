import { ConnectionOptions, NatsConnection } from "@nats-io/transport-node";

export class UnansweredDials {
	readonly servers: ConnectionOptions["servers"][] = [];

	readonly dial = (options?: ConnectionOptions): Promise<NatsConnection> => {
		this.servers.push(options?.servers);

		return new Promise(() => {});
	};
}
