import { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";

import { NatsConnectionState } from "./nats-connection-state";

export interface JetStreamSession {
	readonly connection: Pick<NatsConnection, "request" | "info">;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
	readonly state: { readonly connected: boolean };
}

export interface NatsSession extends JetStreamSession {
	readonly settlements: Pick<NatsConnection, "request">;
	readonly connection: NatsConnection;
	readonly state: NatsConnectionState;
}
