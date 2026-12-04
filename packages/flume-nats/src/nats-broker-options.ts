import { Authenticator } from "@nats-io/transport-node";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly authenticator?: Authenticator | Authenticator[];
}
