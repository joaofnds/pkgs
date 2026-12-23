import { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";
import { NatsConnectionState } from "./nats-connection-state";

/** What the stores and the sweep use of a broker's connection. */
export interface JetStreamSession {
	readonly connection: Pick<NatsConnection, "request">;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
	readonly state: { readonly connected: boolean };
}

/** A broker's connection to its server, open from its dial to its close. */
export interface NatsSession extends JetStreamSession {
	readonly connection: NatsConnection;
	readonly state: NatsConnectionState;
}
