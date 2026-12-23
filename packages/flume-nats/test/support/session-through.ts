import { JetStreamManager, jetstream } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";
import { JetStreamSession } from "../../src/nats-topology-store";

export function sessionThrough(
	connection: NatsConnection,
	manager: JetStreamManager,
): JetStreamSession {
	return {
		connection,
		manager,
		client: jetstream(connection),
		state: { connected: true },
	};
}
