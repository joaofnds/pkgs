import { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";

/** What the stores and the sweep use of a broker's connection. */
export interface JetStreamSession {
	readonly connection: Pick<NatsConnection, "request">;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
	readonly state: { readonly connected: boolean };
}
