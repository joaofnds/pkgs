import { Authenticator } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";

export interface NatsBrokerOptions {
	readonly servers: readonly string[];
	readonly authenticator?: Authenticator | Authenticator[];
	readonly probe?: BrokerProbe;
}
